import type { VaultSettings } from "./credentials/vault-secret-store.ts";
import { isClaudeSubscriptionToken } from "./model/claude-subscription.ts";
import { isDnsLabel } from "../plugins/chassis/src/dns-label.ts";
import {
  deploymentBrokerCredentialsFromEnv,
  type DeploymentBrokerCredential,
} from "./credentials/deployment-credentials.ts";
import { boolEnv, boolEnvStrict, numEnvStrict, optNum } from "./util/env.ts";
import { sandboxSettings, type SandboxSettings } from "./sandbox/sandbox-settings.ts";
import { deploySettings, type DeploySettings } from "./deploy/deploy-settings.ts";
import type { ExternalSlackPolicies } from "./resolution/external-slack.ts";
import { isBearerSecret, isStrongSigningSecret } from "./auth/source-auth.ts";
import { parseSandboxCapabilityTtlMs } from "./auth/capability-token.ts";
import { existsSync, readdirSync } from "node:fs";
import {
  MODEL_PROVIDERS,
  MODEL_REQUEST_CONTEXT_HEADERS,
  isModelProvider,
  parseProviderBaseUrl,
  providerBaseUrlsFromEnv,
  type ModelGatewayTransportConfig,
  type ModelProvider,
  type ProviderBaseUrls,
} from "./model/provider-endpoints.ts";
import { join, resolve } from "node:path";
import {
  parseMemoryCaptureMode,
  parseMemoryCardMode,
  parseMemoryRecallMode,
  type MemoryCaptureMode,
  type MemoryCardMode,
  type MemoryRecallMode,
} from "./memory/policy.ts";
import { parseMemoryStrategyKind, type MemoryStrategyKind } from "./memory/strategy.ts";
import { parseMemoryProviderConfig, type MemoryProviderConfig } from "./memory/provider-config.ts";
import { parsePrivateNetworkOrigins } from "./util/network.ts";
import { sanitizeBranding } from "./resolution/branding.ts";
import type { OrgBranding } from "./resolution/config-store.ts";
import type { OpenAIFederation } from "./voice/openai-credential.ts";
import { VOICE_KEY_ENV, voiceApiKeysFromEnv } from "./voice/providers.ts";
import { CORE_SECRET_SPECS, validateCoreSecretEnv } from "./deployment/secret-schema.ts";
import { DEFAULT_CAPTURE_QUIET_MS } from "./memory/strategies/per-turn.ts";
import {
  parseSecurityPosture,
  SECURITY_SCREEN_MODES,
  type SecurityPosture,
  type SecurityScreenMode,
} from "./security/security-posture.ts";
import { parseSharingPosture, type SharingPosture } from "./resolution/sharing-posture.ts";
import { slackPluginConfigFromEnv, slackAccountConfigsFromEnv, type SlackPluginConfig } from "./slack/config.ts";
import {
  DEFAULT_CODEX_MODEL_ID,
  defaultModelForProvider,
  onlyProvider,
  type ModelProviderAvailability,
} from "./model/pi-models.ts";

import { resolveSwarmSettings, type SwarmSettings } from "./swarms/swarm-settings.ts";

export interface Config extends SandboxSettings, DeploySettings {
  suggestedActivitiesEnabled?: boolean;
  suggestedActivitiesContext?: string;
  swarmsEnabled?: boolean;
  swarmDefaults?: SwarmSettings;
  sessionArchiveRetentionDays?: number;
  production: boolean;
  allowUnauthenticatedCore: boolean;
  port: number;
  publicPort?: number;
  dataDir: string;
  orgId: string;
  databaseUrl?: string;
  databaseCaCert?: string;
  databaseCaCertFile?: string;
  databasePoolUrl?: string;
  databasePoolProcesses?: number;
  databasePoolCaCert?: string;
  securityPosture: SecurityPosture;
  sharingPosture: SharingPosture;
  egressServiceHosts?: string[];
  privateNetworkAllowedOrigins: ReadonlySet<string>;
  brandingDefault?: OrgBranding;
  modelId?: string;
  codexAuthCredential?: string;
  claudeAuthCredential?: string;
  titleModelId?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  voiceApiKeys?: ReturnType<typeof voiceApiKeysFromEnv>;
  modelProvider?: ModelProvider;
  providerBaseUrls: ProviderBaseUrls;
  modelGateway?: ModelGatewayTransportConfig;
  brokerCredentials?: DeploymentBrokerCredential[];
  captureLlmRequests: boolean;
  adminGrants?: string;
  trustedOidcAdminIssuer?: string;
  trustedOidcAdminRole?: "org_admin" | "owner";
  workspaceProvisionerUrl?: string;
  emailAuthPrincipals?: string[];
  emailAuthDomain?: string;
  resendApiKey?: string;
  emailFrom?: string;
  budgetUsdPerWindow?: number;
  orgBudgetUsdPerWindow?: number;
  budgetWindowMs: number;
  execTimeoutDefaultMs: number;
  execTimeoutMaxMs: number;
  turnWallClockMs: number;
  runMaxAgeMs: number;
  runWaitMs: number;
  backgroundJobTtlMs: number;
  sandboxCapabilityTtlMs: number;
  backgroundJobTtlMaxMs: number;
  backgroundWorkEnabled: boolean;
  backgroundDeploymentId?: string;
  deploymentControlSecret?: string;
  spendExportToken?: string;
  buildSha?: string;
  monitorPollMs: number;
  skillSyncPollMs: number;
  monitorHeartbeatMs: number;
  signingSecret?: string;
  signingSecretPrevious?: string;
  capabilitySecret?: string;
  capabilitySecretPrevious?: string;
  capabilityTokenCompression?: boolean;
  portalIdentitySecret?: string;
  requireSignedPortalIdentity?: boolean;
  connectorSecretKey?: string;
  slackEventsPort?: number;
  genericChat?: {
    url: string;
    secret: string;
    issuer: string;
    label?: string;
    mark?: string;
    webContinuation?: boolean;
  };
  apns?: { keyId: string; teamId: string; privateKey: string };
  openaiFederation?: OpenAIFederation;
  secretsBackend: "env" | "aws";
  secretsPrefix: string;
  apiBaseUrl?: string;
  publicUrl?: string;
  gmailPubSub?: { topic?: string; audience: string; serviceAccount: string };
  composioWebhookSecret?: string;
  publicWebUrl?: string;
  chatWebUrl?: string;
  slack?: SlackPluginConfig;
  externalSlackPolicies?: ExternalSlackPolicies;
  skillSigningSecret?: string;
  seedSkills: boolean;
  skillsSeedDir: string;
  pluginSkillDirs: string[];
  deploymentLayerDir?: string;
  layerEnv?: Readonly<Record<string, string | undefined>>;
  snapshotStore: "local" | "s3";
  transferStore: "local" | "s3";
  s3Bucket?: string;
  s3Region?: string;
  vault?: VaultSettings;
  s3Endpoint?: string;
  s3Prefix?: string;
  deployIdleTtlMs?: number;
  deployGitDir: string;
  deployDialTimeoutMs: number;
  deepIdleMachineMs: number;
  devIdleMachineMs: number;
  cronFireConcurrency: number;
  memoryRecall: MemoryRecallMode;
  memoryCapture: MemoryCaptureMode;
  memoryCard: MemoryCardMode;
  memoryStrategy: MemoryStrategyKind;
  memoryProviderConfig?: MemoryProviderConfig;
  memoryCaptureQuietMs: number;
  memoryCaptureMaxTurns?: number;
  workers: number;
  leaseTtlMs: number;
  heartbeatIntervalMs: number;
  reaperIntervalMs: number;
  shutdownDrainMs: number;
  maxAttempts: number;
  maxClaims: number;
  processReaperIntervalMs: number;
  approvalSummaryTimeoutMs: number;
  securityScreenTimeoutMs: number;
  securityScreen: SecurityScreenMode;
  securityScreenClassifier: "model" | "proxy";
  securityScreenProxy?: {
    provider: string;
    endpoint: string;
    token: string;
  };
  surfaceDebugFooter: boolean;
}

export function configuredModel(config: Config): string | undefined {
  if (
    !config.modelId &&
    !config.anthropicApiKey &&
    !config.modelProvider &&
    companySubscriptionAuth(config) === "openai"
  )
    return DEFAULT_CODEX_MODEL_ID;
  return config.modelId;
}

export function providerKeysPresent(config: Config): ModelProviderAvailability {
  return {
    anthropic: Boolean(config.anthropicApiKey || config.claudeAuthCredential),
    openai: Boolean(config.openaiApiKey),
    openrouter: Boolean(config.openrouterApiKey),
    ...(config.codexAuthCredential ? { codexOAuth: true } : {}),
  };
}

export function baseModelProviders(config: Config): ModelProviderAvailability | undefined {
  return config.modelProvider ? onlyProvider(config.modelProvider) : undefined;
}

export function companySubscriptionAuth(config: Config): ModelProvider | undefined {
  if (config.anthropicApiKey ? isClaudeSubscriptionToken(config.anthropicApiKey) : config.claudeAuthCredential)
    return "anthropic";
  if (config.codexAuthCredential) return "openai";
  return undefined;
}

const DEFAULT_ORG_ID = "default-org";

export function orgId(): string {
  return process.env.ORG_ID ?? DEFAULT_ORG_ID;
}

export function orgScope(): string {
  return `org:${orgId()}`;
}

export const CONFIG_DEFAULTS = {
  sessionArchiveRetentionDays: 90,
  port: 8080,
  budgetWindowMs: 86_400_000,
  execTimeoutDefaultSec: 120,
  execTimeoutMaxSec: 300,
  turnWallClockSec: 0,
  runMaxAgeMs: 24 * 60 * 60_000,
  backgroundJobTtlSec: 1800,
  backgroundJobTtlMaxSec: 3600,
  backgroundWorkEnabled: true,
  monitorPollMs: 10_000,
  skillSyncPollMs: 0,
  deployDialTimeoutMs: 20_000,
  deepIdleMachineMs: 3 * 24 * 60 * 60_000,
  devIdleMachineMs: 2 * 60 * 60_000,
  cronFireConcurrency: 4,
  monitorHeartbeatSec: 180,
  approvalSummaryTimeoutMs: 6_000,
  securityScreenTimeoutMs: 15_000,
  workers: 16,
  leaseTtlMs: 120_000,
  heartbeatIntervalMs: 10_000,
  reaperIntervalMs: 15_000,
  shutdownDrainMs: 30_000,
  maxAttempts: 3,
  maxClaims: 8,
  processReaperIntervalMs: 30_000,
} as const;

export const defaultHeartbeatIntervalMs = (leaseTtlMs: number): number => Math.max(1_000, Math.floor(leaseTtlMs / 3));

const SVG_PATH_MAX = 4000;
const SVG_PATH_CHARS = new Set("MmLlHhVvCcSsQqTtAaZz0123456789.-+eE, \t\n");

function isSvgPathData(value: string): boolean {
  return value.length <= SVG_PATH_MAX && [...value].every((ch) => SVG_PATH_CHARS.has(ch));
}

function orgBrandingFromEnv(env: NodeJS.ProcessEnv): Config["brandingDefault"] {
  return sanitizeBranding({
    accent: env.ORG_BRAND_ACCENT,
    mark: env.ORG_BRAND_MARK,
    selfLabel: env.ORG_BRAND_SELF_LABEL,
    orgName: env.ORG_BRAND_ORG_NAME,
  });
}

function secretsBackendEnvStrict(value: string | undefined, prefix: string): Config["secretsBackend"] {
  if (value === undefined || value.trim() === "") return "env";
  const backend = value.trim();
  if (backend === "env") return backend;
  if (backend === "aws") {
    if (!prefix)
      throw new Error(
        "SECRETS_BACKEND=aws requires a non-empty SECRETS_PREFIX (e.g. qm-prod-) so lookups can't collide across stacks sharing an account.",
      );
    return backend;
  }
  throw new Error(`SECRETS_BACKEND=${JSON.stringify(value)} is not recognized — use env or aws, or unset it.`);
}

function securityPostureEnvStrict(value: string | undefined): SecurityPosture {
  if (value === undefined || value.trim() === "") return "auto";
  const posture = parseSecurityPosture(value);
  if (posture) return posture;
  throw new Error(
    `HARNESS_SECURITY_POSTURE=${JSON.stringify(value)} is not recognized — use dangerous, auto, or strict, or unset it.`,
  );
}

function sharingPostureEnvStrict(value: string | undefined): SharingPosture {
  if (value === undefined || value.trim() === "") return "isolated";
  const posture = parseSharingPosture(value);
  if (posture) return posture;
  throw new Error(
    `HARNESS_SHARING_POSTURE=${JSON.stringify(value)} is not recognized — use isolated or open, or unset it.`,
  );
}

function choiceEnvStrict<T extends string>(name: string, value: string | undefined, choices: readonly T[]): T {
  if (value === undefined || value.trim() === "") return choices[0]!;
  const choice = value.trim().toLowerCase();
  if ((choices as readonly string[]).includes(choice)) return choice as T;
  throw new Error(`${name}=${JSON.stringify(value)} is not recognized — use ${choices.join(", ")}, or unset it.`);
}

function csvPaths(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (boolEnv(value) === false) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => resolve(p));
}

export function modelGatewayFromEnv(env: NodeJS.ProcessEnv): ModelGatewayTransportConfig | undefined {
  const names = ["MODEL_GATEWAY_URL", "MODEL_GATEWAY_API_KEY", "MODEL_GATEWAY_API_KEY_HEADER", "MODEL_GATEWAY_MODELS"];
  if (!names.some((name) => env[name]?.trim())) return undefined;
  for (const name of names.filter((name) => name !== "MODEL_GATEWAY_MODELS")) {
    if (!env[name]?.trim()) throw new Error(`${name} is required when model gateway routing is configured`);
  }
  const apiKeyHeader = env.MODEL_GATEWAY_API_KEY_HEADER!.trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(apiKeyHeader)) {
    throw new Error("MODEL_GATEWAY_API_KEY_HEADER must be a valid HTTP header name");
  }
  if (Object.hasOwn(MODEL_REQUEST_CONTEXT_HEADERS, apiKeyHeader.toLowerCase())) {
    throw new Error("MODEL_GATEWAY_API_KEY_HEADER cannot be a QM request context header");
  }
  const models: Record<string, string> = {};
  for (const mapping of env.MODEL_GATEWAY_MODELS?.trim() ? env.MODEL_GATEWAY_MODELS.split(",") : []) {
    const separator = mapping.indexOf("=");
    const source = mapping.slice(0, separator).trim();
    const target = mapping.slice(separator + 1).trim();
    if (separator < 1 || !source || !target) throw new Error(`invalid MODEL_GATEWAY_MODELS mapping: ${mapping}`);
    if (models[source]) throw new Error(`duplicate MODEL_GATEWAY_MODELS source: ${source}`);
    models[source] = target;
  }
  const name = env.MODEL_GATEWAY_NAME?.trim();
  return {
    ...(name ? { name } : {}),
    url: parseProviderBaseUrl("MODEL_GATEWAY_URL", env.MODEL_GATEWAY_URL!),
    apiKey: env.MODEL_GATEWAY_API_KEY!,
    apiKeyHeader,
    models,
  };
}

const DEPLOYMENT_MODEL_CREDENTIALS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "CLAUDE_AUTH_CREDENTIAL",
  "CODEX_AUTH_CREDENTIAL",
  ...VOICE_KEY_ENV,
];

function workspaceProvisionerUrl(env: NodeJS.ProcessEnv): string {
  const url = env.WORKSPACE_PROVISIONER_URL!;
  if (!URL.canParse(url)) throw new Error("WORKSPACE_PROVISIONER_URL must be an absolute URL");
  if (!isStrongSigningSecret(env.CORE_SIGNING_SECRET))
    throw new Error("WORKSPACE_PROVISIONER_URL requires CORE_SIGNING_SECRET to sign provisioning requests");
  const shared = DEPLOYMENT_MODEL_CREDENTIALS.filter((name) => env[name]?.trim());
  if (shared.length)
    throw new Error(
      `WORKSPACE_PROVISIONER_URL cannot be combined with deployment model credentials: ${shared.join(", ")}`,
    );
  return url;
}

function defaultPluginSkillDirs(): string[] {
  const root = resolve("./plugins");
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, "skills"))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

function modelProviderEnvStrict(env: NodeJS.ProcessEnv): ModelProvider | undefined {
  const declared = env.MODEL_PROVIDER?.trim();
  if (!declared) return undefined;
  if (!isModelProvider(declared)) {
    throw new Error(
      `MODEL_PROVIDER=${JSON.stringify(declared)} is not recognized — use ${MODEL_PROVIDERS.join(", ")}.`,
    );
  }
  if (!defaultModelForProvider(declared)) {
    throw new Error(
      `MODEL_PROVIDER=${declared} cannot serve a base model — no ${declared} model is available, so every turn would be refused.`,
    );
  }
  return declared;
}

const KUBERNETES_SERVICE_ACCOUNT_TOKEN = "/var/run/secrets/kubernetes.io/serviceaccount/token";

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

function vaultEnv(env: NodeJS.ProcessEnv): Pick<Config, "vault"> {
  if (!env.VAULT_ADDR) return {};
  const method = env.VAULT_AUTH_METHOD || "token";
  const base = {
    addr: stripTrailingSlashes(env.VAULT_ADDR),
    kvMount: env.VAULT_KV_MOUNT || "secret",
    ...(env.VAULT_NAMESPACE ? { namespace: env.VAULT_NAMESPACE } : {}),
  };
  if (method === "token") {
    if (!env.VAULT_TOKEN && !env.VAULT_TOKEN_FILE) {
      throw new Error("VAULT_AUTH_METHOD=token needs VAULT_TOKEN or VAULT_TOKEN_FILE");
    }
    return {
      vault: {
        ...base,
        auth: {
          method,
          ...(env.VAULT_TOKEN ? { token: env.VAULT_TOKEN } : {}),
          ...(env.VAULT_TOKEN_FILE ? { tokenFile: env.VAULT_TOKEN_FILE } : {}),
        },
      },
    };
  }
  if (method !== "kubernetes" && method !== "jwt") {
    throw new Error(`VAULT_AUTH_METHOD=${JSON.stringify(method)} is not recognized — use token, kubernetes or jwt`);
  }
  if (!env.VAULT_AUTH_ROLE) throw new Error(`VAULT_AUTH_METHOD=${method} needs VAULT_AUTH_ROLE`);
  const jwtFile = env.VAULT_AUTH_JWT_FILE || (method === "kubernetes" ? KUBERNETES_SERVICE_ACCOUNT_TOKEN : undefined);
  if (!jwtFile) throw new Error("VAULT_AUTH_METHOD=jwt needs VAULT_AUTH_JWT_FILE");
  return {
    vault: { ...base, auth: { method, mount: env.VAULT_AUTH_MOUNT || method, role: env.VAULT_AUTH_ROLE, jwtFile } },
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const s3Endpoint = env.AWS_ENDPOINT_URL_S3?.trim();
  if (s3Endpoint) {
    let endpoint: URL;
    try {
      endpoint = new URL(s3Endpoint);
    } catch {
      throw new Error("AWS_ENDPOINT_URL_S3 must be an HTTP or HTTPS URL");
    }
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error(
        "AWS_ENDPOINT_URL_S3 must be an HTTP or HTTPS URL without credentials, query parameters, or a fragment",
      );
  }
  if ((env.CORE_SIGNING_SECRET_PREVIOUS || env.CAPABILITY_SECRET_PREVIOUS) && !env.CAPABILITY_SECRET)
    throw new Error("rotating with *_PREVIOUS secrets needs a separate CAPABILITY_SECRET");
  const token = env.SPEND_EXPORT_TOKEN;
  if (token) {
    const reused = Object.entries(env).some(([name, value]) => name !== "SPEND_EXPORT_TOKEN" && value === token);
    if (!isStrongSigningSecret(token) || !isBearerSecret(token) || reused)
      throw new Error(
        "SPEND_EXPORT_TOKEN must be at least 32 characters, have no surrounding whitespace and differ from every other environment value",
      );
  }
  if (env.BACKGROUND_DEPLOYMENT_ID !== undefined) {
    if (!env.BACKGROUND_DEPLOYMENT_ID.trim() || env.BACKGROUND_DEPLOYMENT_ID.length > 256)
      throw new Error("BACKGROUND_DEPLOYMENT_ID must be nonempty and at most 256 characters");
    if (
      !isStrongSigningSecret(env.CORE_SIGNING_SECRET) ||
      !isStrongSigningSecret(env.DEPLOYMENT_CONTROL_SECRET) ||
      env.DEPLOYMENT_CONTROL_SECRET === env.CORE_SIGNING_SECRET
    )
      throw new Error(
        "BACKGROUND_DEPLOYMENT_ID requires a distinct DEPLOYMENT_CONTROL_SECRET of at least 32 characters and CORE_SIGNING_SECRET",
      );
  }
  const swarmDefaults = resolveSwarmSettings(
    env.SWARM_DEFAULTS === undefined ? undefined : JSON.parse(env.SWARM_DEFAULTS),
  );
  const codexAuthCredential = env.CODEX_AUTH_CREDENTIAL?.trim() || undefined;
  const claudeAuthCredential = env.CLAUDE_AUTH_CREDENTIAL?.trim() || undefined;
  const publicApiUrl = env.PUBLIC_API_URL ?? env.AGENT_API_URL;
  const publicUrl = env.PUBLIC_WEB_URL || publicApiUrl;
  const deploy = deploySettings(env, publicUrl);
  const missingSecrets = validateCoreSecretEnv(env);
  if (missingSecrets.length) {
    const described = missingSecrets.map((name) => {
      const reason = CORE_SECRET_SPECS.find((spec) => spec.name === name)?.reason;
      return reason ? `${name} (${reason})` : name;
    });
    throw new Error(`missing or insecure required core secrets: ${described.join(", ")}`);
  }
  if (env.NODE_ENV === "production" && !env.PUBLIC_PORT?.trim())
    throw new Error("PUBLIC_PORT is required in production: core serves the web UI and sign-in on it");
  if (env.PUBLIC_PORT?.trim() && env.PUBLIC_PORT.trim() === (env.PORT?.trim() || "8080"))
    throw new Error(
      `PUBLIC_PORT and PORT are both ${env.PUBLIC_PORT.trim()}; core's API and its public front door need separate ports`,
    );
  const modelProvider = modelProviderEnvStrict(env);
  const sandbox = sandboxSettings(env);
  const dataDir = resolve(env.DATA_DIR ?? "./data");

  const securityScreen = choiceEnvStrict("SECURITY_SCREEN", env.SECURITY_SCREEN, SECURITY_SCREEN_MODES);
  const securityScreenClassifier = choiceEnvStrict("SECURITY_SCREEN_CLASSIFIER", env.SECURITY_SCREEN_CLASSIFIER, [
    "model",
    "proxy",
  ] as const);
  const proxyProvider = env.SECURITY_SCREEN_PROXY_PROVIDER?.trim();
  const proxyEndpoint = env.SECURITY_SCREEN_PROXY_ENDPOINT?.trim();
  const proxyToken = env.SECURITY_SCREEN_PROXY_TOKEN?.trim();
  const hasProxyConfig = [proxyProvider, proxyEndpoint, proxyToken].some(Boolean);
  if (securityScreenClassifier === "proxy" && (!proxyProvider || !proxyEndpoint || !proxyToken)) {
    throw new Error(
      "SECURITY_SCREEN_CLASSIFIER=proxy requires SECURITY_SCREEN_PROXY_PROVIDER, SECURITY_SCREEN_PROXY_ENDPOINT, and SECURITY_SCREEN_PROXY_TOKEN",
    );
  }
  if (securityScreenClassifier !== "proxy" && hasProxyConfig) {
    throw new Error("SECURITY_SCREEN_PROXY_* requires SECURITY_SCREEN_CLASSIFIER=proxy");
  }
  if (proxyProvider && !isDnsLabel(proxyProvider)) {
    throw new Error("SECURITY_SCREEN_PROXY_PROVIDER must be a lowercase DNS label");
  }
  if (proxyProvider === "surface" || proxyProvider === "origin") {
    throw new Error("SECURITY_SCREEN_PROXY_PROVIDER must not collide with a security screen metadata field");
  }
  if (proxyEndpoint) {
    try {
      const url = new URL(proxyEndpoint);
      if (url.protocol !== "https:" || url.username || url.password || url.hash || url.hostname.endsWith("."))
        throw new Error("endpoint");
    } catch {
      throw new Error(
        "SECURITY_SCREEN_PROXY_ENDPOINT must be an HTTPS URL without credentials, a fragment, or a trailing hostname dot",
      );
    }
  }
  const securityScreenTimeoutMs =
    numEnvStrict("SECURITY_SCREEN_TIMEOUT_MS", env.SECURITY_SCREEN_TIMEOUT_MS) ??
    CONFIG_DEFAULTS.securityScreenTimeoutMs;
  if (
    !Number.isSafeInteger(securityScreenTimeoutMs) ||
    securityScreenTimeoutMs <= 0 ||
    securityScreenTimeoutMs > 2_147_483_647
  ) {
    throw new Error("SECURITY_SCREEN_TIMEOUT_MS must be a positive integer no greater than 2147483647");
  }
  const providerBaseUrls = providerBaseUrlsFromEnv(env);
  const modelGateway = modelGatewayFromEnv(env);
  const brokerCredentials = deploymentBrokerCredentialsFromEnv(env);
  const turnWallClockMs =
    (numEnvStrict("TURN_WALL_CLOCK_SEC", env.TURN_WALL_CLOCK_SEC) ?? CONFIG_DEFAULTS.turnWallClockSec) * 1000;
  const runMaxAgeMs =
    numEnvStrict("RUN_MAX_AGE_MS", env.RUN_MAX_AGE_MS) ??
    (turnWallClockMs > 0 ? 2 * turnWallClockMs : CONFIG_DEFAULTS.runMaxAgeMs);
  const slack = slackPluginConfigFromEnv(env);
  const externalSlackPolicies = Object.fromEntries(
    [...(slack ? [slack] : []), ...slackAccountConfigsFromEnv(env)]
      .filter((account) => account.externalAccess)
      .map((account) => [account.accountId ?? "default", account.externalAccess!]),
  );
  const slackEventsPort =
    env.SLACK_EVENTS_MODE?.trim() === "http" ? numEnvStrict("SLACK_EVENTS_PORT", env.SLACK_EVENTS_PORT) : undefined;
  const genericChatSet = [env.GENERIC_CHAT_URL, env.GENERIC_CHAT_SECRET, env.GENERIC_CHAT_ISSUER].map(
    (v) => !!v?.trim(),
  );
  if (new Set(genericChatSet).size > 1)
    throw new Error("GENERIC_CHAT_URL, GENERIC_CHAT_SECRET and GENERIC_CHAT_ISSUER must be set together");
  const [apnsKeyId, apnsTeamId, apnsPrivateKey] = [env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_PRIVATE_KEY].map((v) =>
    v?.trim(),
  );
  if (new Set([apnsKeyId, apnsTeamId, apnsPrivateKey].map(Boolean)).size > 1)
    throw new Error("APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY must be set together");
  const [openaiIdentityProviderId, openaiServiceAccountId] = [
    env.OPENAI_IDENTITY_PROVIDER_ID,
    env.OPENAI_SERVICE_ACCOUNT_ID,
  ].map((v) => v?.trim());
  if (Boolean(openaiIdentityProviderId) !== Boolean(openaiServiceAccountId))
    throw new Error("OPENAI_IDENTITY_PROVIDER_ID and OPENAI_SERVICE_ACCOUNT_ID must be set together");
  if (openaiIdentityProviderId && env.OPENAI_API_KEY?.trim())
    throw new Error("OPENAI_IDENTITY_PROVIDER_ID cannot be combined with OPENAI_API_KEY");
  const genericChatMark = env.GENERIC_CHAT_MARK?.trim();
  const genericChatWebContinuation = boolEnvStrict("GENERIC_CHAT_WEB_CONTINUATION", env.GENERIC_CHAT_WEB_CONTINUATION);
  if (genericChatMark && !isSvgPathData(genericChatMark))
    throw new Error(`GENERIC_CHAT_MARK must be SVG path data of at most ${SVG_PATH_MAX} characters`);
  if (
    slackEventsPort !== undefined &&
    (!Number.isSafeInteger(slackEventsPort) || slackEventsPort <= 0 || slackEventsPort > 65_535)
  ) {
    throw new Error("SLACK_EVENTS_PORT must be an integer from 1 through 65535");
  }
  const privateNetworkAllowedOrigins = parsePrivateNetworkOrigins(env.PRIVATE_NETWORK_ALLOWED_ORIGINS);
  const memoryProviderConfig = parseMemoryProviderConfig(env.MEMORY_PROVIDER_CONFIG, env);
  return {
    suggestedActivitiesEnabled: boolEnvStrict("SUGGESTED_ACTIVITIES_ENABLED", env.SUGGESTED_ACTIVITIES_ENABLED) ?? true,
    ...(env.SUGGESTED_ACTIVITIES_CONTEXT ? { suggestedActivitiesContext: env.SUGGESTED_ACTIVITIES_CONTEXT } : {}),
    production: env.NODE_ENV === "production",
    allowUnauthenticatedCore: boolEnvStrict("ALLOW_UNAUTHENTICATED_CORE", env.ALLOW_UNAUTHENTICATED_CORE) ?? false,
    port: numEnvStrict("PORT", env.PORT) ?? CONFIG_DEFAULTS.port,
    ...optNum(env, "PUBLIC_PORT", "publicPort"),
    dataDir,
    orgId: env.ORG_ID ?? DEFAULT_ORG_ID,
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    ...(env.DATABASE_POOL_URL ? { databasePoolUrl: env.DATABASE_POOL_URL } : {}),
    ...optNum(env, "DATABASE_POOL_PROCESSES", "databasePoolProcesses"),
    ...(env.DATABASE_POOL_CA_CERT ? { databasePoolCaCert: env.DATABASE_POOL_CA_CERT } : {}),
    ...(env.DATABASE_CA_CERT ? { databaseCaCert: env.DATABASE_CA_CERT } : {}),
    ...(env.DATABASE_CA_CERT_FILE ? { databaseCaCertFile: env.DATABASE_CA_CERT_FILE } : {}),
    securityPosture: securityPostureEnvStrict(env.HARNESS_SECURITY_POSTURE),
    sharingPosture: sharingPostureEnvStrict(env.HARNESS_SHARING_POSTURE),
    securityScreen,
    securityScreenClassifier,
    ...(securityScreenClassifier === "proxy"
      ? { securityScreenProxy: { provider: proxyProvider!, endpoint: proxyEndpoint!, token: proxyToken! } }
      : {}),
    ...(env.EGRESS_SERVICE_HOSTS
      ? {
          egressServiceHosts: env.EGRESS_SERVICE_HOSTS.split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(orgBrandingFromEnv(env) ? { brandingDefault: orgBrandingFromEnv(env) } : {}),
    ...(env.PI_MODEL ? { modelId: env.PI_MODEL } : {}),
    ...(codexAuthCredential ? { codexAuthCredential } : {}),
    ...(claudeAuthCredential ? { claudeAuthCredential } : {}),
    ...(env.PI_TITLE_MODEL ? { titleModelId: env.PI_TITLE_MODEL } : {}),
    ...(env.ANTHROPIC_API_KEY ? { anthropicApiKey: env.ANTHROPIC_API_KEY } : {}),
    ...(env.OPENAI_API_KEY ? { openaiApiKey: env.OPENAI_API_KEY } : {}),
    ...(env.OPENROUTER_API_KEY ? { openrouterApiKey: env.OPENROUTER_API_KEY } : {}),
    voiceApiKeys: voiceApiKeysFromEnv(env),
    ...(modelProvider ? { modelProvider } : {}),
    providerBaseUrls,
    ...(modelGateway ? { modelGateway } : {}),
    ...(brokerCredentials.length ? { brokerCredentials } : {}),
    ...(env.TRUSTED_OIDC_ADMIN_ISSUER ? { trustedOidcAdminIssuer: env.TRUSTED_OIDC_ADMIN_ISSUER } : {}),
    ...(env.TRUSTED_OIDC_ADMIN_ROLE
      ? {
          trustedOidcAdminRole: choiceEnvStrict("TRUSTED_OIDC_ADMIN_ROLE", env.TRUSTED_OIDC_ADMIN_ROLE, [
            "org_admin",
            "owner",
          ] as const),
        }
      : {}),
    ...(env.WORKSPACE_PROVISIONER_URL ? { workspaceProvisionerUrl: workspaceProvisionerUrl(env) } : {}),
    ...(env.ADMIN_GRANTS ? { adminGrants: env.ADMIN_GRANTS } : {}),
    ...(env.AUTH_ALLOWED_EMAILS
      ? {
          emailAuthPrincipals: [
            ...new Set(
              env.AUTH_ALLOWED_EMAILS.split(",")
                .map((email) => email.trim().toLowerCase())
                .filter(Boolean),
            ),
          ],
        }
      : {}),
    ...(env.AUTH_ALLOWED_EMAIL_DOMAIN?.trim()
      ? { emailAuthDomain: env.AUTH_ALLOWED_EMAIL_DOMAIN.trim().toLowerCase() }
      : {}),
    ...(env.RESEND_API_KEY?.trim() ? { resendApiKey: env.RESEND_API_KEY.trim() } : {}),
    ...(env.AUTH_EMAIL_FROM?.trim() ? { emailFrom: env.AUTH_EMAIL_FROM.trim() } : {}),
    captureLlmRequests: boolEnvStrict("PI_CAPTURE_REQUESTS", env.PI_CAPTURE_REQUESTS) ?? true,
    ...optNum(env, "BUDGET_USD_PER_WINDOW", "budgetUsdPerWindow"),
    ...optNum(env, "ORG_BUDGET_USD_PER_WINDOW", "orgBudgetUsdPerWindow"),
    budgetWindowMs: numEnvStrict("BUDGET_WINDOW_MS", env.BUDGET_WINDOW_MS) ?? CONFIG_DEFAULTS.budgetWindowMs,
    execTimeoutDefaultMs:
      (numEnvStrict("EXEC_TIMEOUT_DEFAULT_SEC", env.EXEC_TIMEOUT_DEFAULT_SEC) ??
        CONFIG_DEFAULTS.execTimeoutDefaultSec) * 1000,
    execTimeoutMaxMs:
      (numEnvStrict("EXEC_TIMEOUT_MAX_SEC", env.EXEC_TIMEOUT_MAX_SEC) ?? CONFIG_DEFAULTS.execTimeoutMaxSec) * 1000,
    turnWallClockMs,
    swarmsEnabled: boolEnvStrict("SWARMS_ENABLED", env.SWARMS_ENABLED) ?? true,
    ...sessionArchiveSettings(env),
    swarmDefaults,
    runMaxAgeMs,
    runWaitMs: (turnWallClockMs > 0 ? turnWallClockMs : runMaxAgeMs) + 60_000,
    sandboxCapabilityTtlMs: parseSandboxCapabilityTtlMs(env.SANDBOX_CAPABILITY_TTL_HOURS),
    backgroundJobTtlMs:
      (numEnvStrict("BACKGROUND_JOB_TTL_SEC", env.BACKGROUND_JOB_TTL_SEC) ?? CONFIG_DEFAULTS.backgroundJobTtlSec) *
      1000,
    backgroundJobTtlMaxMs:
      (numEnvStrict("BACKGROUND_JOB_TTL_MAX_SEC", env.BACKGROUND_JOB_TTL_MAX_SEC) ??
        CONFIG_DEFAULTS.backgroundJobTtlMaxSec) * 1000,
    backgroundWorkEnabled:
      boolEnvStrict("BACKGROUND_WORK_ENABLED", env.BACKGROUND_WORK_ENABLED) ?? CONFIG_DEFAULTS.backgroundWorkEnabled,
    ...(env.BACKGROUND_DEPLOYMENT_ID
      ? { backgroundDeploymentId: env.BACKGROUND_DEPLOYMENT_ID, deploymentControlSecret: env.DEPLOYMENT_CONTROL_SECRET }
      : {}),
    ...(env.SPEND_EXPORT_TOKEN ? { spendExportToken: env.SPEND_EXPORT_TOKEN } : {}),
    ...(env.GIT_SHA ? { buildSha: env.GIT_SHA } : {}),
    monitorPollMs: numEnvStrict("MONITOR_POLL_MS", env.MONITOR_POLL_MS) ?? CONFIG_DEFAULTS.monitorPollMs,
    skillSyncPollMs: numEnvStrict("SKILL_SYNC_POLL_MS", env.SKILL_SYNC_POLL_MS) ?? CONFIG_DEFAULTS.skillSyncPollMs,
    monitorHeartbeatMs:
      (numEnvStrict("MONITOR_HEARTBEAT_SEC", env.MONITOR_HEARTBEAT_SEC) ?? CONFIG_DEFAULTS.monitorHeartbeatSec) * 1000,
    ...(env.CORE_SIGNING_SECRET ? { signingSecret: env.CORE_SIGNING_SECRET } : {}),
    ...(env.CORE_SIGNING_SECRET_PREVIOUS ? { signingSecretPrevious: env.CORE_SIGNING_SECRET_PREVIOUS } : {}),
    ...(env.CAPABILITY_SECRET_PREVIOUS ? { capabilitySecretPrevious: env.CAPABILITY_SECRET_PREVIOUS } : {}),
    ...((env.CAPABILITY_SECRET ?? env.CORE_SIGNING_SECRET)
      ? { capabilitySecret: env.CAPABILITY_SECRET ?? env.CORE_SIGNING_SECRET }
      : {}),
    ...((env.PORTAL_IDENTITY_SECRET ?? env.CORE_SIGNING_SECRET)
      ? { portalIdentitySecret: env.PORTAL_IDENTITY_SECRET ?? env.CORE_SIGNING_SECRET }
      : {}),
    capabilityTokenCompression:
      boolEnvStrict("CAPABILITY_TOKEN_COMPRESSION", env.CAPABILITY_TOKEN_COMPRESSION) ?? false,
    requireSignedPortalIdentity: env.REQUIRE_SIGNED_PORTAL_IDENTITY === "1",
    ...(env.CONNECTOR_SECRET_KEY ? { connectorSecretKey: env.CONNECTOR_SECRET_KEY } : {}),
    ...(slackEventsPort !== undefined ? { slackEventsPort } : {}),
    ...(env.GENERIC_CHAT_URL?.trim() && env.GENERIC_CHAT_SECRET?.trim() && env.GENERIC_CHAT_ISSUER?.trim()
      ? {
          genericChat: {
            url: env.GENERIC_CHAT_URL.trim(),
            secret: env.GENERIC_CHAT_SECRET.trim(),
            issuer: env.GENERIC_CHAT_ISSUER.trim(),
            ...(env.GENERIC_CHAT_LABEL?.trim() ? { label: env.GENERIC_CHAT_LABEL.trim() } : {}),
            ...(genericChatMark ? { mark: genericChatMark } : {}),
            ...(genericChatWebContinuation ? { webContinuation: true } : {}),
          },
        }
      : {}),
    ...(apnsKeyId && apnsTeamId && apnsPrivateKey
      ? { apns: { keyId: apnsKeyId, teamId: apnsTeamId, privateKey: apnsPrivateKey } }
      : {}),
    ...(openaiIdentityProviderId && openaiServiceAccountId
      ? {
          openaiFederation: { identityProviderId: openaiIdentityProviderId, serviceAccountId: openaiServiceAccountId },
        }
      : {}),
    secretsBackend: secretsBackendEnvStrict(env.SECRETS_BACKEND, env.SECRETS_PREFIX ?? ""),
    secretsPrefix: env.SECRETS_PREFIX ?? "",
    layerEnv: { ...env },
    ...(publicApiUrl ? { apiBaseUrl: publicApiUrl } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    composioWebhookSecret:
      publicUrl && URL.canParse(publicUrl) && new URL(publicUrl).protocol === "https:"
        ? env.COMPOSIO_WEBHOOK_SECRET?.trim() || undefined
        : undefined,
    ...(env.GMAIL_PUBSUB_AUDIENCE && env.GMAIL_PUBSUB_SERVICE_ACCOUNT
      ? {
          gmailPubSub: {
            topic: env.GMAIL_PUBSUB_TOPIC?.trim() || undefined,
            audience: env.GMAIL_PUBSUB_AUDIENCE,
            serviceAccount: env.GMAIL_PUBSUB_SERVICE_ACCOUNT,
          },
        }
      : {}),
    ...(env.PUBLIC_WEB_URL ? { publicWebUrl: env.PUBLIC_WEB_URL } : {}),
    ...((boolEnvStrict("CHAT_WEB_LINKS", env.CHAT_WEB_LINKS) ?? true) && env.PUBLIC_WEB_URL
      ? { chatWebUrl: env.PUBLIC_WEB_URL }
      : {}),
    ...(slack ? { slack } : {}),
    externalSlackPolicies,
    ...(env.SKILL_SIGNING_SECRET ? { skillSigningSecret: env.SKILL_SIGNING_SECRET } : {}),
    seedSkills: boolEnvStrict("SEED_SKILLS", env.SEED_SKILLS) ?? true,
    skillsSeedDir: resolve(env.SKILLS_SEED_DIR ?? "./skills-seed"),
    pluginSkillDirs: csvPaths(env.PLUGIN_SKILLS_DIRS) ?? defaultPluginSkillDirs(),
    ...(env.DEPLOYMENT_LAYER ? { deploymentLayerDir: resolve(env.DEPLOYMENT_LAYER) } : {}),
    memoryRecall: parseMemoryRecallMode(env.MEMORY_RECALL),
    memoryCapture: parseMemoryCaptureMode(env.MEMORY_CAPTURE),
    memoryCard: parseMemoryCardMode(env.MEMORY_CARD),
    memoryStrategy: parseMemoryStrategyKind(env.MEMORY_STRATEGY),
    ...(memoryProviderConfig ? { memoryProviderConfig } : {}),
    privateNetworkAllowedOrigins,
    memoryCaptureQuietMs:
      numEnvStrict("MEMORY_CAPTURE_QUIET_MS", env.MEMORY_CAPTURE_QUIET_MS) ?? DEFAULT_CAPTURE_QUIET_MS,
    ...optNum(env, "MEMORY_CAPTURE_MAX_TURNS", "memoryCaptureMaxTurns"),
    snapshotStore: env.SNAPSHOT_STORE === "s3" ? "s3" : "local",
    transferStore: env.TRANSFER_STORE === "s3" ? "s3" : "local",
    ...(env.S3_BUCKET ? { s3Bucket: env.S3_BUCKET } : {}),
    ...vaultEnv(env),
    ...(env.S3_REGION ? { s3Region: env.S3_REGION } : {}),
    ...(s3Endpoint ? { s3Endpoint } : {}),
    ...(env.S3_PREFIX ? { s3Prefix: env.S3_PREFIX } : {}),
    ...optNum(env, "DEPLOY_IDLE_TTL_MS", "deployIdleTtlMs"),
    deployGitDir: env.DEPLOY_GIT_DIR ? resolve(env.DEPLOY_GIT_DIR) : join(dataDir, "deploy-git"),
    deployDialTimeoutMs:
      numEnvStrict("DEPLOY_DIAL_TIMEOUT_MS", env.DEPLOY_DIAL_TIMEOUT_MS) ?? CONFIG_DEFAULTS.deployDialTimeoutMs,
    deepIdleMachineMs:
      numEnvStrict("DEEP_IDLE_MACHINE_MS", env.DEEP_IDLE_MACHINE_MS) ?? CONFIG_DEFAULTS.deepIdleMachineMs,
    devIdleMachineMs: numEnvStrict("DEV_IDLE_MACHINE_MS", env.DEV_IDLE_MACHINE_MS) ?? CONFIG_DEFAULTS.devIdleMachineMs,
    cronFireConcurrency:
      numEnvStrict("CRON_FIRE_CONCURRENCY", env.CRON_FIRE_CONCURRENCY) ?? CONFIG_DEFAULTS.cronFireConcurrency,
    workers: numEnvStrict("WORKERS", env.WORKERS) ?? CONFIG_DEFAULTS.workers,
    leaseTtlMs: numEnvStrict("LEASE_TTL_MS", env.LEASE_TTL_MS) ?? CONFIG_DEFAULTS.leaseTtlMs,
    heartbeatIntervalMs:
      numEnvStrict("HEARTBEAT_INTERVAL_MS", env.HEARTBEAT_INTERVAL_MS) ??
      defaultHeartbeatIntervalMs(numEnvStrict("LEASE_TTL_MS", env.LEASE_TTL_MS) ?? CONFIG_DEFAULTS.leaseTtlMs),
    reaperIntervalMs: numEnvStrict("REAPER_INTERVAL_MS", env.REAPER_INTERVAL_MS) ?? CONFIG_DEFAULTS.reaperIntervalMs,
    shutdownDrainMs: numEnvStrict("SHUTDOWN_DRAIN_MS", env.SHUTDOWN_DRAIN_MS) ?? CONFIG_DEFAULTS.shutdownDrainMs,
    maxAttempts: numEnvStrict("MAX_ATTEMPTS", env.MAX_ATTEMPTS) ?? CONFIG_DEFAULTS.maxAttempts,
    maxClaims: numEnvStrict("MAX_CLAIMS", env.MAX_CLAIMS) ?? CONFIG_DEFAULTS.maxClaims,
    processReaperIntervalMs:
      numEnvStrict("PROCESS_REAPER_INTERVAL_MS", env.PROCESS_REAPER_INTERVAL_MS) ??
      CONFIG_DEFAULTS.processReaperIntervalMs,
    approvalSummaryTimeoutMs:
      numEnvStrict("APPROVAL_SUMMARY_TIMEOUT_MS", env.APPROVAL_SUMMARY_TIMEOUT_MS) ??
      CONFIG_DEFAULTS.approvalSummaryTimeoutMs,
    securityScreenTimeoutMs,
    surfaceDebugFooter: boolEnvStrict("SURFACE_DEBUG_FOOTER", env.SURFACE_DEBUG_FOOTER) ?? false,
    ...sandbox,
    ...deploy,
  };
}

const MAX_ARCHIVE_RETENTION_DAYS = 36_500;

function sessionArchiveSettings(env: NodeJS.ProcessEnv): Pick<Config, "sessionArchiveRetentionDays"> {
  const days = numEnvStrict("SESSION_ARCHIVE_RETENTION_DAYS", env.SESSION_ARCHIVE_RETENTION_DAYS);
  if (days !== undefined && !(Number.isSafeInteger(days) && days >= 0 && days <= MAX_ARCHIVE_RETENTION_DAYS))
    throw new Error(
      `SESSION_ARCHIVE_RETENTION_DAYS must be a whole number of days up to ${MAX_ARCHIVE_RETENTION_DAYS}, or 0 to keep archives forever`,
    );
  if (!boolEnvStrict("SESSION_ARCHIVES_ENABLED", env.SESSION_ARCHIVES_ENABLED)) return {};
  return { sessionArchiveRetentionDays: days ?? CONFIG_DEFAULTS.sessionArchiveRetentionDays };
}
