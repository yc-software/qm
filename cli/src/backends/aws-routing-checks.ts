import { awsCoreHostnames, awsPortalAppsDomain, validAlbHostname } from "../aws-routing.ts";
import https from "node:https";
import { createHash } from "node:crypto";
import { lookup, resolveCname } from "node:dns/promises";
import { resolve } from "node:path";
import { CliError, errMessage, header } from "../log.ts";
import { type AwsConfig, type QmConfig } from "../config.ts";
import { serviceDef, isServiceName } from "../services.ts";
import {
  requireAws,
  deployedAwsServices,
  awsJson,
  ECS_SERVICE_BATCH_SIZE,
  CORE_PUBLIC_PORT_NAME,
  chunks,
  targetHealth,
} from "./aws-api.ts";

export function assertAwsPublicListener(
  publicUrl: string,
  listener: { Protocol?: string; Port?: number; Certificates?: Array<{ CertificateArn?: string }> },
): void {
  const protocol = new URL(publicUrl).protocol;
  if (protocol === "https:") {
    if (listener.Protocol !== "HTTPS" || listener.Port !== 443) {
      throw new Error(
        `publicUrl is HTTPS but the ALB listener is ${listener.Protocol ?? "missing"}:${listener.Port ?? "missing"}; configure certificate_arn and apply Terraform`,
      );
    }
    if (!listener.Certificates?.some((certificate) => Boolean(certificate.CertificateArn))) {
      throw new Error(
        "publicUrl is HTTPS but the ALB listener has no certificate; configure certificate_arn and apply Terraform",
      );
    }
    return;
  }
  if (protocol === "http:") {
    if (listener.Protocol !== "HTTP" || listener.Port !== 80) {
      throw new Error(
        `publicUrl is HTTP but the ALB listener is ${listener.Protocol ?? "missing"}:${listener.Port ?? "missing"}`,
      );
    }
    return;
  }
  throw new Error(`publicUrl must use http or https (got ${protocol})`);
}

interface AwsPublicListener {
  ListenerArn?: string;
  Protocol?: string;
  Port?: number;
  Certificates?: Array<{ CertificateArn?: string }>;
  DefaultActions?: Array<{
    Type?: string;
    TargetGroupArn?: string;
    FixedResponseConfig?: { StatusCode?: string };
    RedirectConfig?: { Protocol?: string; Port?: string; StatusCode?: string };
  }>;
}

interface AwsPublicFrontDoor {
  loadBalancerArn: string;
  dnsName: string;
  listener: AwsPublicListener;
}

export function awsPublicOrigin(config: QmConfig): URL {
  const value = config.env.core?.AWS_PUBLIC_ORIGIN_URL?.trim() || config.publicUrl;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
    return url;
  } catch {
    throw new Error("env.core.AWS_PUBLIC_ORIGIN_URL must be an HTTP(S) URL when set");
  }
}

function isHttpsRedirectListener(listener: AwsPublicListener): boolean {
  if (listener.Protocol !== "HTTP" || listener.Port !== 80) return false;
  const actions = listener.DefaultActions ?? [];
  return actions.length === 1 && actions[0]?.Type === "redirect" && actions[0].RedirectConfig?.Protocol === "HTTPS";
}

interface AwsServiceConnectConfiguration {
  enabled?: boolean;
  namespace?: string;
  services?: Array<{
    portName?: string;
    discoveryName?: string;
    clientAliases?: Array<{ dnsName?: string; port?: number }>;
  }>;
}

export interface AwsEcsRoutingService {
  serviceName?: string;
  status?: string;
  serviceConnectConfiguration?: AwsServiceConnectConfiguration;
  deployments?: Array<{
    status?: string;
    serviceConnectConfiguration?: AwsServiceConnectConfiguration;
  }>;
  loadBalancers?: Array<{
    targetGroupArn?: string;
    containerPort?: number;
    advancedConfiguration?: {
      alternateTargetGroupArn?: string;
      productionListenerRule?: string;
    };
  }>;
}

function awsServiceConnectConfiguration(
  service: Pick<AwsEcsRoutingService, "serviceConnectConfiguration" | "deployments">,
): AwsServiceConnectConfiguration | undefined {
  return (
    service.serviceConnectConfiguration ??
    service.deployments?.find((deployment) => deployment.status === "PRIMARY")?.serviceConnectConfiguration
  );
}

export function assertAwsServiceDiscovery(
  config: QmConfig,
  ecsServices: ReadonlyMap<string, AwsEcsRoutingService>,
): void {
  const aws = requireAws(config);
  const namespaces =
    awsJson<{ Namespaces?: Array<{ Id?: string; Name?: string; Arn?: string }> }>(aws, [
      "servicediscovery",
      "list-namespaces",
    ]).Namespaces ?? [];
  let namespaceId: string | undefined;
  let registrations: Array<{ Arn?: string; Name?: string }> = [];
  for (const name of deployedAwsServices(aws)) {
    const ecsService = ecsServices.get(name);
    const connect = ecsService ? awsServiceConnectConfiguration(ecsService) : undefined;
    if (!connect?.enabled) throw new Error(`ECS service ${name} does not have Service Connect enabled`);
    const namespace = namespaces.find((item) => item.Arn === connect.namespace || item.Name === connect.namespace);
    if (!connect.namespace || !namespace?.Id)
      throw new Error(`ECS service ${name} references a missing Cloud Map namespace`);
    if (namespaceId && namespaceId !== namespace.Id)
      throw new Error("ECS services must share their Service Connect namespace");
    if (!namespaceId) {
      namespaceId = namespace.Id;
      registrations =
        awsJson<{ Services?: Array<{ Arn?: string; Name?: string }> }>(aws, [
          "servicediscovery",
          "list-services",
          "--filters",
          `Name=NAMESPACE_ID,Values=${namespaceId},Condition=EQ`,
        ]).Services ?? [];
    }
    const endpoints = connect.services?.filter((service) => service.portName === name) ?? [];
    if (endpoints.length !== 1)
      throw new Error(`ECS service ${name} does not publish its named ${name} port through Service Connect`);
    const endpoint = endpoints[0]!;
    const discoveryName = endpoint.discoveryName ?? endpoint.portName;
    if (!registrations.some((service) => service.Name === discoveryName && service.Arn)) {
      throw new Error(`service ${discoveryName} is missing from ${namespace.Name}`);
    }
    const expectedDns = `${name}.${aws.networking.cloudMapNamespace}`;
    const expectedPort = isServiceName(name) ? serviceDef(name).docker.internalPort : 8080;
    if (!endpoint.clientAliases?.some((alias) => alias.dnsName === expectedDns && alias.port === expectedPort)) {
      throw new Error(`ECS service ${name} does not publish the ${expectedDns}:${expectedPort} client alias`);
    }
  }
}

function awsEcsRoutingServices(config: QmConfig): ReadonlyMap<string, AwsEcsRoutingService> {
  const aws = requireAws(config);
  const entries = deployedAwsServices(aws).map((name) => [name, aws.services[name]!] as const);
  const services: AwsEcsRoutingService[] = [];
  const failures: Array<{ arn?: string; reason?: string }> = [];
  for (const batch of chunks(
    entries.map(([, spec]) => spec.ecsService),
    ECS_SERVICE_BATCH_SIZE,
  )) {
    const described = awsJson<{
      services?: AwsEcsRoutingService[];
      failures?: Array<{ arn?: string; reason?: string }>;
    }>(aws, ["ecs", "describe-services", "--cluster", aws.cluster, "--services", ...batch]);
    services.push(...(described.services ?? []));
    failures.push(...(described.failures ?? []));
  }
  if (failures.length) {
    throw new Error(
      `could not describe ECS routing attachments: ${failures.map((failure) => `${failure.arn ?? "unknown"} (${failure.reason ?? "unknown"})`).join(", ")}`,
    );
  }
  return new Map(
    entries.map(([name, spec]) => {
      const service = services.find((candidate) => candidate.serviceName === spec.ecsService);
      if (!service) throw new Error(`ECS service ${spec.ecsService} is missing`);
      return [name, service] as const;
    }),
  );
}

export function awsPublicFrontDoor(config: QmConfig): AwsPublicFrontDoor {
  const aws = requireAws(config);
  const albName =
    aws.alb ?? `${aws.cluster.slice(0, 23)}-${createHash("sha1").update(aws.cluster).digest("hex").slice(0, 8)}`;
  const loadBalancer = awsJson<{
    LoadBalancers?: Array<{ LoadBalancerArn?: string; DNSName?: string; State?: { Code?: string } }>;
  }>(aws, ["elbv2", "describe-load-balancers", "--names", albName]).LoadBalancers?.[0];
  if (!loadBalancer?.LoadBalancerArn || !loadBalancer.DNSName || loadBalancer.State?.Code !== "active") {
    throw new Error(`load balancer is ${loadBalancer?.State?.Code ?? "missing"}`);
  }
  const listeners =
    awsJson<{ Listeners?: AwsPublicListener[] }>(aws, [
      "elbv2",
      "describe-listeners",
      "--load-balancer-arn",
      loadBalancer.LoadBalancerArn,
    ]).Listeners ?? [];
  const origin = awsPublicOrigin(config);
  const httpsFrontDoor = origin.protocol === "https:";
  const redirects = httpsFrontDoor ? listeners.filter(isHttpsRedirectListener) : [];
  const candidates = listeners.filter((listener) => !redirects.includes(listener));
  if (candidates.length !== 1 || redirects.length > 1) {
    const found = listeners
      .map(
        (listener) =>
          `${listener.Protocol ?? "unknown"}:${listener.Port ?? "?"} (default ${listener.DefaultActions?.map((action) => action.Type ?? "unknown").join("+") || "none"})`,
      )
      .join(", ");
    throw new Error(
      `expected exactly one public listener${httpsFrontDoor ? " plus at most one port-80 HTTPS-redirect listener" : ""}, found ${found || "none"}`,
    );
  }
  const listener = candidates[0];
  if (!listener?.ListenerArn) throw new Error("public listener is missing");
  assertAwsPublicListener(origin.toString(), listener);
  return { loadBalancerArn: loadBalancer.LoadBalancerArn, dnsName: loadBalancer.DNSName, listener };
}

export function assertCloudFrontLayerTarget(config: QmConfig, url: URL, target: string): void {
  interface Distribution {
    DomainName?: string;
    Status?: string;
    Enabled?: boolean;
    ContinuousDeploymentPolicyId?: string;
    CacheBehaviors?: { Quantity?: number };
    DefaultCacheBehavior?: {
      TargetOriginId?: string;
      MaxTTL?: number;
      CachePolicyId?: string;
      FunctionAssociations?: { Quantity?: number };
      LambdaFunctionAssociations?: { Quantity?: number };
    };
    Origins?: {
      Items?: Array<{
        Id?: string;
        DomainName?: string;
        OriginPath?: string;
        CustomOriginConfig?: { OriginProtocolPolicy?: string; HTTPPort?: number };
      }>;
    };
  }
  const distributions =
    awsJson<{ DistributionList?: { Items?: Distribution[] } }>(requireAws(config), ["cloudfront", "list-distributions"])
      .DistributionList?.Items ?? [];
  const matches = distributions.filter((distribution) => distribution.DomainName === url.hostname);
  const distribution = matches.length === 1 ? matches[0] : undefined;
  const behavior = distribution?.DefaultCacheBehavior;
  const origin = distribution?.Origins?.Items?.find((item) => item.Id === behavior?.TargetOriginId);
  if (
    !distribution?.Enabled ||
    distribution.Status !== "Deployed" ||
    distribution.ContinuousDeploymentPolicyId ||
    behavior?.MaxTTL !== 0 ||
    behavior.CachePolicyId ||
    distribution.CacheBehaviors?.Quantity !== 0 ||
    (behavior?.FunctionAssociations?.Quantity ?? 0) !== 0 ||
    (behavior?.LambdaFunctionAssociations?.Quantity ?? 0) !== 0 ||
    origin?.DomainName?.toLowerCase().replace(/\.$/, "") !== target ||
    origin.OriginPath ||
    origin.CustomOriginConfig?.OriginProtocolPolicy !== "http-only" ||
    origin.CustomOriginConfig.HTTPPort !== 80 ||
    (url.port && url.port !== "443")
  ) {
    throw new CliError(
      "AWS deployment-layer HTTPS proxy must be a deployed CloudFront distribution routing directly to the selected ALB without alternate behaviors, origin paths, or edge functions",
    );
  }
}

interface AwsIngressRoute {
  service: string;
  paths: readonly string[];
  hosts: readonly string[];
}

const CORE_API_ROUTE = "core";

function awsIngressRoutes(config: QmConfig): ReadonlyMap<string, AwsIngressRoute> {
  const aws = requireAws(config);
  const routes = new Map<string, AwsIngressRoute>();
  for (const [name, service] of Object.entries(aws.services)) {
    if (service?.publicPaths?.length) routes.set(name, { service: name, paths: service.publicPaths, hosts: [] });
  }
  const coreHosts = awsCoreHostnames(config);
  if (coreHosts.length && !aws.sharedAlb) routes.set(CORE_API_ROUTE, { service: "core", paths: [], hosts: coreHosts });
  routes.set(CORE_PUBLIC_PORT_NAME, { service: "core", paths: ["/*"], hosts: [] });
  return routes;
}

export function awsTargetGroupName(config: QmConfig, route: string): string {
  const aws = requireAws(config);
  return (
    aws.services[route === CORE_PUBLIC_PORT_NAME ? "core" : route]?.targetGroup ??
    `${aws.cluster.slice(0, 20)}-${route.replaceAll("-", "").slice(0, 4)}-${createHash("sha1").update(`${aws.cluster}:${route}`).digest("hex").slice(0, 6)}`
  );
}

export function assertAwsPublicRouting(
  config: QmConfig,
  ecsServices?: ReadonlyMap<string, AwsEcsRoutingService>,
): ReadonlyMap<string, string> {
  const aws = requireAws(config);
  const routes = awsIngressRoutes(config);
  const ingress = [...routes.keys()];
  const publicPaths = new Map(
    [...routes].flatMap(([name, route]) =>
      route.service === name && route.paths.length ? [[name, route.paths] as const] : [],
    ),
  );
  const coreHosts = routes.get(CORE_API_ROUTE)?.hosts ?? [];
  const { loadBalancerArn, listener } = awsPublicFrontDoor(config);
  const targetGroups =
    awsJson<{ TargetGroups?: Array<{ TargetGroupArn?: string; TargetGroupName?: string }> }>(aws, [
      "elbv2",
      "describe-target-groups",
      "--load-balancer-arn",
      loadBalancerArn,
    ]).TargetGroups ?? [];
  const routingServices = ecsServices ?? awsEcsRoutingServices(config);
  const targets = new Map<string, string>();
  const alternateTargets = new Map<string, string>();
  const productionRules = new Map<string, string>();
  const expectedTargetArns = new Set<string>();
  for (const name of ingress) {
    const owner = routes.get(name)!.service;
    const attachments = routingServices.get(owner)?.loadBalancers ?? [];
    let targetArn: string | undefined;
    if (name === CORE_API_ROUTE) {
      const apiPort = serviceDef("core").docker.internalPort;
      const onApiPort = attachments.filter((item) => item.containerPort === apiPort);
      if (onApiPort.length !== 1) {
        throw new Error(
          `ECS service core must be attached to one target group on container port ${apiPort} for core's API host rules (${routes.get(name)!.hosts.join(", ")})`,
        );
      }
      targetArn = onApiPort[0]!.targetGroupArn;
    } else {
      const expectedName = awsTargetGroupName(config, name);
      targetArn = targetGroups.find((group) => group.TargetGroupName === expectedName)?.TargetGroupArn;
    }
    if (!targetArn || !targetGroups.some((group) => group.TargetGroupArn === targetArn)) {
      throw new Error(`target group for ${name} is missing`);
    }
    const attachment = attachments.find((item) => item.targetGroupArn === targetArn);
    if (!attachment) {
      throw new Error(`ECS service ${owner} is not attached to its ${name} target group`);
    }
    targets.set(name, targetArn);
    expectedTargetArns.add(targetArn);
    const alternate = attachment.advancedConfiguration?.alternateTargetGroupArn;
    const productionRule = attachment.advancedConfiguration?.productionListenerRule;
    if (Boolean(alternate) !== Boolean(productionRule)) {
      throw new Error(`ECS service ${name} has an incomplete blue/green load-balancer configuration`);
    }
    if (alternate && productionRule) {
      if (!targetGroups.some((group) => group.TargetGroupArn === alternate)) {
        throw new Error(`alternate target group for ${name} is missing`);
      }
      alternateTargets.set(name, alternate);
      productionRules.set(name, productionRule);
      expectedTargetArns.add(alternate);
    }
  }
  const ingressServices = new Set([...routes.values()].map((route) => route.service));
  for (const name of deployedAwsServices(aws)) {
    if (
      !ingressServices.has(name) &&
      !(isServiceName(name) && serviceDef(name).tcpIngress) &&
      (routingServices.get(name)?.loadBalancers ?? []).length
    ) {
      throw new Error(`private ECS service ${name} is attached to a load balancer`);
    }
  }
  const rules =
    awsJson<{
      Rules?: Array<{
        RuleArn?: string;
        Priority?: string;
        IsDefault?: boolean;
        Actions?: Array<{
          Type?: string;
          TargetGroupArn?: string;
          ForwardConfig?: { TargetGroups?: Array<{ TargetGroupArn?: string; Weight?: number }> };
        }>;
        Conditions?: Array<{
          Field?: string;
          Values?: string[];
          PathPatternConfig?: { Values?: string[] };
          HostHeaderConfig?: { Values?: string[] };
        }>;
      }>;
    }>(aws, ["elbv2", "describe-rules", "--listener-arn", listener.ListenerArn!]).Rules ?? [];
  const operatorRules = aws.sharedAlb ? new Set<string>() : operatorManagedRules(aws, rules);
  const operatorTargetArns = new Set(
    rules.filter((rule) => operatorRules.has(rule.RuleArn ?? "")).flatMap((rule) => ruleTargetArns(rule.Actions)),
  );
  if (
    !aws.sharedAlb &&
    targetGroups.some(
      (group) =>
        !group.TargetGroupArn ||
        (!expectedTargetArns.has(group.TargetGroupArn) && !operatorTargetArns.has(group.TargetGroupArn)),
    )
  ) {
    throw new Error("ALB has target groups for private or unknown services");
  }
  if (alternateTargets.size && alternateTargets.size !== ingress.length) {
    throw new Error("ALB cannot mix rolling and blue/green ingress services");
  }
  if (aws.sharedAlb && (ingress.length !== 1 || alternateTargets.size !== 1 || awsCoreHostnames(config).length)) {
    throw new Error("shared ALB requires one blue/green core front-door ingress without additional public routes");
  }
  const defaults = listener.DefaultActions ?? [];
  if (alternateTargets.size) {
    if (
      defaults.length !== 1 ||
      defaults[0]?.Type !== "fixed-response" ||
      defaults[0].FixedResponseConfig?.StatusCode !== "404" ||
      defaults[0].TargetGroupArn
    ) {
      throw new Error("blue/green listener default must return a fixed 404 response");
    }
  } else if (
    defaults.length !== 1 ||
    defaults[0]?.Type !== "forward" ||
    defaults[0].TargetGroupArn !== targets.get(CORE_PUBLIC_PORT_NAME)
  ) {
    throw new Error("listener default does not route only to the core front door");
  }
  let nonDefault = rules.filter((rule) => !rule.IsDefault && !operatorRules.has(rule.RuleArn ?? ""));
  if (aws.sharedAlb) {
    const hostname = new URL(config.publicUrl).hostname.toLowerCase();
    const portalAppsDomain = awsPortalAppsDomain(config);
    const expectedHosts = [hostname, ...(portalAppsDomain ? [`*.${portalAppsDomain}`] : [])];
    const overlaps = (a: string, b: string): boolean => {
      if (a === b) return true;
      if (a.startsWith("*.")) return b.endsWith(a.slice(1));
      if (b.startsWith("*.")) return a.endsWith(b.slice(1));
      return false;
    };
    const ownRule = productionRules.get(CORE_PUBLIC_PORT_NAME);
    for (const rule of nonDefault) {
      const hosts = rule.Conditions?.filter((condition) => condition.Field === "host-header");
      const values = (hosts?.[0]?.HostHeaderConfig?.Values ?? hosts?.[0]?.Values ?? []).map((value) =>
        value.toLowerCase(),
      );
      const companyHosts = values.filter((value) => validAlbHostname(value));
      if (
        hosts?.length !== 1 ||
        companyHosts.length !== 1 ||
        values.some(
          (value) =>
            !validAlbHostname(value) &&
            !(
              value.startsWith("*.") &&
              validAlbHostname(value.slice(2)) &&
              value.slice(2).endsWith(`.${companyHosts[0]}`)
            ),
        )
      ) {
        throw new Error("shared ALB rules require one company hostname and company-contained app wildcards");
      }
      const matchesHost = values.some((value) =>
        expectedHosts.some((expected) => overlaps(value, expected) || overlaps(expected, value)),
      );
      if (rule.RuleArn === ownRule) {
        if (values.length !== expectedHosts.length || expectedHosts.some((value) => !values.includes(value)))
          throw new Error("shared ALB front-door rule must match only this company and its configured app hostname");
      } else {
        const referencesOwnTarget = ruleTargetArns(rule.Actions).some((arn) => expectedTargetArns.has(arn));
        if (matchesHost || referencesOwnTarget) throw new Error("shared ALB has an overlapping company route");
      }
    }
    nonDefault = nonDefault
      .filter((rule) => rule.RuleArn === ownRule)
      .map((rule) => ({
        ...rule,
        Conditions: rule.Conditions?.filter((condition) => condition.Field !== "host-header"),
      }));
  }
  const pluginRules = new Set<(typeof nonDefault)[number]>();
  for (const [name, paths] of publicPaths) {
    const matches = nonDefault.filter((rule) =>
      alternateTargets.size
        ? rule.RuleArn === productionRules.get(name)
        : rule.Actions?.length === 1 &&
          rule.Actions[0]?.Type === "forward" &&
          rule.Actions[0]?.TargetGroupArn === targets.get(name),
    );
    const rule = matches[0];
    const condition = rule?.Conditions?.length === 1 ? rule.Conditions[0] : undefined;
    const actual =
      condition?.Field === "path-pattern" ? (condition.PathPatternConfig?.Values ?? condition.Values ?? []) : [];
    if (
      matches.length !== 1 ||
      !rule ||
      actual.length !== paths.length ||
      paths.some((path) => !actual.includes(path))
    ) {
      throw new Error(`public plugin ${name} must route exactly its declared publicPaths`);
    }
    pluginRules.add(rule);
  }
  for (const rule of pluginRules) {
    const priority = Number(rule.Priority);
    if (
      !Number.isInteger(priority) ||
      priority < 1 ||
      nonDefault.some(
        (other) =>
          !pluginRules.has(other) && (!Number.isInteger(Number(other.Priority)) || priority >= Number(other.Priority)),
      )
    ) {
      throw new Error("public plugin routes must precede core routes");
    }
  }

  if (alternateTargets.size) {
    if (nonDefault.length !== ingress.length) {
      throw new Error("blue/green ALB has unexpected non-default rules");
    }
    for (const name of ingress) {
      const rule = nonDefault.find((candidate) => candidate.RuleArn === productionRules.get(name));
      const action = rule?.Actions?.length === 1 ? rule.Actions[0] : undefined;
      const weightedTargets = action?.ForwardConfig?.TargetGroups ?? [];
      const primary = targets.get(name)!;
      const alternate = alternateTargets.get(name)!;
      const expected = new Set([primary, alternate]);
      const active = weightedTargets.filter((target) => (target.Weight ?? 0) > 0);
      if (
        action?.Type !== "forward" ||
        weightedTargets.length !== 2 ||
        weightedTargets.some((target) => !target.TargetGroupArn || !expected.has(target.TargetGroupArn)) ||
        active.length !== 1 ||
        !active[0]?.TargetGroupArn
      ) {
        throw new Error(`blue/green ALB rule for ${name} must route to exactly one of its two target groups`);
      }
      const condition = rule?.Conditions?.length === 1 ? rule.Conditions[0] : undefined;
      const route = routes.get(name)!;
      const field = route.hosts.length ? "host-header" : "path-pattern";
      const expectedValues = route.hosts.length ? route.hosts : route.paths;
      const values =
        condition?.Field !== field
          ? []
          : (
              (field === "host-header" ? condition.HostHeaderConfig?.Values : condition.PathPatternConfig?.Values) ??
              condition.Values ??
              []
            ).map((value) => (field === "host-header" ? value.toLowerCase() : value));
      if (values.length !== expectedValues.length || expectedValues.some((value) => !values.includes(value))) {
        throw new Error(`blue/green ALB rule for ${name} does not match its production route`);
      }
      targets.set(name, active[0].TargetGroupArn);
    }
    return targets;
  }
  nonDefault = nonDefault.filter((rule) => !pluginRules.has(rule));
  if (coreHosts.length) {
    const apiTarget = targets.get(CORE_API_ROUTE);
    const hostRules = nonDefault.filter(
      (rule) =>
        rule.Actions?.length === 1 &&
        rule.Actions[0]?.Type === "forward" &&
        rule.Actions[0]?.TargetGroupArn === apiTarget,
    );
    const routed = new Set<string>();
    for (const rule of hostRules) {
      const condition = rule.Conditions?.length === 1 ? rule.Conditions[0] : undefined;
      const values =
        condition?.Field === "host-header"
          ? (condition.HostHeaderConfig?.Values ?? condition.Values ?? []).map((value) => value.toLowerCase())
          : [];
      if (!values.length || values.some((value) => !coreHosts.includes(value))) {
        throw new Error(`core API host rules must match only ${coreHosts.join(", ")} by host header`);
      }
      for (const value of values) routed.add(value);
    }
    if (routed.size !== coreHosts.length) {
      throw new Error(`core API host rules must route ${coreHosts.join(", ")} to core's API target group`);
    }
    nonDefault = nonDefault.filter((rule) => !hostRules.includes(rule));
  }
  if (nonDefault.length) throw new Error("ALB has non-default rules beyond the declared plugin and core API routes");
  return targets;
}

const AWS_OPERATOR_RULE_TAG = "qm:operator-managed";

function ruleTargetArns(
  actions: Array<{
    TargetGroupArn?: string;
    ForwardConfig?: { TargetGroups?: Array<{ TargetGroupArn?: string }> };
  }> = [],
): string[] {
  return actions.flatMap((action) =>
    [
      action.TargetGroupArn,
      ...(action.ForwardConfig?.TargetGroups ?? []).map((target) => target.TargetGroupArn),
    ].filter((arn): arn is string => Boolean(arn)),
  );
}

function operatorManagedRules(aws: AwsConfig, rules: Array<{ RuleArn?: string; IsDefault?: boolean }>): Set<string> {
  const arns = rules.filter((rule) => !rule.IsDefault && rule.RuleArn).map((rule) => rule.RuleArn!);
  const tagged = new Set<string>();
  for (const batch of chunks(arns, 20)) {
    const described =
      awsJson<{ TagDescriptions?: Array<{ ResourceArn?: string; Tags?: Array<{ Key?: string }> }> }>(aws, [
        "elbv2",
        "describe-tags",
        "--resource-arns",
        ...batch,
      ]).TagDescriptions ?? [];
    for (const description of described) {
      if (description.ResourceArn && description.Tags?.some((tag) => tag.Key === AWS_OPERATOR_RULE_TAG))
        tagged.add(description.ResourceArn);
    }
  }
  return tagged;
}

export function assertAwsPublicFrontDoor(config: QmConfig): void {
  try {
    assertAwsPublicRouting(config);
  } catch (error) {
    throw new CliError(`AWS public front door is not ready for deployment: ${errMessage(error)}`);
  }
}

export async function assertAwsPublicNetwork(config: QmConfig, rejectServerErrors = false): Promise<void> {
  const originHostname = awsPublicOrigin(config).hostname.toLowerCase().replace(/\.$/, "");
  const albHostname = awsPublicFrontDoor(config).dnsName.toLowerCase().replace(/\.$/, "");
  if (originHostname !== albHostname) {
    const [cnames, publicAddresses, albAddresses] = await Promise.all([
      resolveCname(originHostname).catch(() => []),
      lookup(originHostname, { all: true })
        .then((values) => values.map((value) => value.address))
        .catch(() => []),
      lookup(albHostname, { all: true })
        .then((values) => values.map((value) => value.address))
        .catch(() => []),
    ]);
    const cnameMatch = cnames.some((name) => name.toLowerCase().replace(/\.$/, "") === albHostname);
    const albSet = new Set(albAddresses);
    const addressMatch = publicAddresses.some((address) => albSet.has(address));
    if (!cnameMatch && !addressMatch) {
      throw new CliError(`AWS public origin ${originHostname} does not resolve to this stack's ALB ${albHostname}`);
    }
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(config.publicUrl, { redirect: "manual", signal: controller.signal });
    await response.body?.cancel();
    if (rejectServerErrors && response.status >= 500) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    throw new CliError(`AWS public URL is not reachable with trusted TLS and matching DNS: ${errMessage(error)}`);
  } finally {
    clearTimeout(timeout);
  }
}

export function assertAwsHealthyIngress(config: QmConfig, targets: ReadonlyMap<string, string>): void {
  const aws = requireAws(config);
  for (const [name, targetGroupArn] of targets) {
    const health = targetHealth(aws, targetGroupArn);
    if (!health.some((target) => target.TargetHealth?.State === "healthy")) {
      const states = health.map(
        (target) =>
          `${target.TargetHealth?.State ?? "unknown"}${target.TargetHealth?.Reason ? ` (${target.TargetHealth.Reason})` : ""}`,
      );
      throw new Error(`${name} target group has no healthy targets${states.length ? `: ${states.join(", ")}` : ""}`);
    }
  }
}
