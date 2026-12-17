import { createManagedSlack } from "./surfaces/slack-managed.ts";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import type { Config } from "./config.ts";
import { buildApp } from "./wiring.ts";
import { createServer } from "./api/server.ts";
import { dockerDaemonFailure } from "./deploy/docker-deploy-provider.ts";
import { errMessage, reportFailure, reportFailureAs, swallowAs } from "./util/errors.ts";
import { sleep } from "./util/async.ts";
import { createSweeper } from "./util/sweeper.ts";
import {
  normalizeSlackApiUrl,
  slackAccountConfigsFromEnv,
  slackPluginConfigFromEnv,
  startSlackPlugin,
} from "./slack/index.ts";
import { slackWebClientFactory } from "./slack/web-client.ts";
import { createSlackRuntimeReconciler } from "./surfaces/slack-runtime.ts";
import { createTenantSlackRuntimes } from "./surfaces/slack-tenants.ts";
import type { SlackPluginConfig } from "./slack/config.ts";
import { personaSlackAccount } from "./types.ts";
import { cronQueueMisconfigured, installCronQueue } from "./cron/job-queue.ts";
import { migrateDatabase } from "./persistence/pg-pool.ts";
import { bindBootTenant, inBootTenant, readBootTenant } from "./tenants/boot.ts";
import { loadTenant, perTenant } from "./tenants/cache.ts";
import { sessionLifetime } from "../plugins/portal/src/session.ts";
import { startFrontDoor } from "./web/front-door.ts";
import { sweepDictationSpool } from "./api/routes/voice.ts";
import { openaiFederatedCredential } from "./voice/openai-credential.ts";
import { parseAllowedOrigins } from "../plugins/portal/src/cors.ts";
import { createWebEvents } from "./api/routes/web-events.ts";
import { webMeConfig } from "./api/routes/web-me.ts";
import { createWebShell } from "./web/shell.ts";
import { resolveBranding } from "./resolution/branding.ts";
import { orgScope } from "./config.ts";
import { createBrandingCache, type OrgBranding } from "../plugins/chassis/src/branding.ts";

function tenantBranding(load: () => Promise<OrgBranding>): () => Promise<OrgBranding> {
  const caches = perTenant(() => createBrandingCache(load));
  return () => caches().forRender();
}

function envSlackAccountRuntimes(
  env: NodeJS.ProcessEnv,
  tenant: string | undefined,
  startPlugin: (config: SlackPluginConfig, tenant: string) => Promise<{ stop(): Promise<void> }>,
) {
  const accounts = slackAccountConfigsFromEnv(env);
  if (!tenant) {
    if (accounts.length)
      console.error("[slack] misconfiguration: env-configured Slack accounts need a single-tenant install; ignored");
    return [];
  }
  return accounts.map((account) =>
    createSlackRuntimeReconciler({
      startPaused: true,
      load: () => Promise.resolve({ version: `environment:${account.accountId}`, config: account }),
      startPlugin: (config) => startPlugin(config, tenant),
      onError: reportFailureAs("slack account reconciliation", undefined, `account=${account.accountId}`),
    }),
  );
}

export function apiServerDeps(
  config: Config,
  env: NodeJS.ProcessEnv,
  built: ReturnType<typeof buildApp>,
  tenant: string | undefined,
  reconcile?: () => Promise<void>,
) {
  const slackConfig = slackPluginConfigFromEnv(env);
  const slackApiUrl = env.SLACK_API_URL?.trim() ? normalizeSlackApiUrl(env.SLACK_API_URL.trim()) : undefined;
  let slackEnvironmentState: "absent" | "configured" | "partial" =
    env.SLACK_BOT_TOKEN || env.SLACK_APP_TOKEN ? "partial" : "absent";
  if (slackConfig) slackEnvironmentState = "configured";
  return {
    ...built,
    slackEnvironmentState: tenant ? slackEnvironmentState : "absent",
    slackEnvBotToken: tenant ? slackConfig?.botToken : undefined,
    ...(tenant ? { slackEnvTenant: tenant } : {}),
    ...(slackApiUrl ? { slackWebClient: slackWebClientFactory(slackApiUrl) } : {}),
    managedSlack: env.QM_SLACK_SERVICE_URL
      ? createManagedSlack({
          serviceUrl: env.QM_SLACK_SERVICE_URL,
          ...(env.QM_SLACK_SERVICE_TOKEN ? { token: env.QM_SLACK_SERVICE_TOKEN } : {}),
          appId: env.QM_SLACK_APP_ID ?? "",
          store: built.slackInstallation,
          reconcile,
        })
      : undefined,
    openaiApiKey: config.openaiApiKey,
    ...(config.openaiFederation
      ? { openaiFederatedCredential: openaiFederatedCredential(config.openaiFederation) }
      : {}),
    ...(env.PORTAL_SESSION_SECRET
      ? {
          portalSession: {
            secret: env.PORTAL_SESSION_SECRET,
            maxAgeSeconds: sessionLifetime(env).max,
            apiOrigins: parseAllowedOrigins(env.PORTAL_API_ALLOWED_ORIGINS).origins,
          },
        }
      : {}),
  };
}

export async function startQm(
  config: Config,
  { env = {}, ...overrides }: Parameters<typeof buildApp>[1] & { env?: NodeJS.ProcessEnv } = {},
) {
  const built = buildApp(config, overrides);
  if (config.databaseUrl) await migrateDatabase(config.databaseUrl);
  if (config.databaseUrl)
    await installCronQueue(config.databaseUrl).catch((error: unknown) => {
      if (!cronQueueMisconfigured(error)) throw error;
      console.error(`[scheduler] misconfiguration: could not install the cron job queue: ${errMessage(error)}`);
    });
  const tenant = await bindBootTenant(() => readBootTenant(config.databaseUrl!));
  const serverDeps = apiServerDeps(
    config,
    env,
    built,
    tenant,
    config.backgroundWorkEnabled ? () => slackRuntime.reconcile() : undefined,
  );
  const { managedSlack } = serverDeps;
  const slackConfig = slackPluginConfigFromEnv(env);
  const draining = new AbortController();
  const web =
    config.publicPort === undefined
      ? undefined
      : {
          events: createWebEvents(built.app, built),
          me: webMeConfig(env),
          shell: createWebShell(
            { ...config, publicPort: config.publicPort },
            env,
            tenantBranding(() => resolveBranding(built.config, orgScope(), config.brandingDefault)),
            built.directory.tenantForAppHost,
          ),
        };
  const server = createServer(built.app, {
    ...serverDeps,
    ...(web ? { web } : {}),
    draining: draining.signal,
  });

  await inBootTenant(tenant, async () => {
    if (tenant) await loadTenant().catch(swallowAs("boot tenant load", undefined));
    await built.deploymentLayerReady();
  });
  server.listen(config.port);
  await once(server, "listening");
  void sweepDictationSpool();
  const frontDoor =
    web && (await startFrontDoor({ ...config, publicPort: config.publicPort! }, env, server, web.shell));
  web?.events.start();

  console.log(
    `[qm] listening on :${config.port} (org=${config.orgId}, ` +
      `workers=${config.workers}, backgroundWork=${config.backgroundWorkEnabled})`,
  );

  if (config.deployAppsDomain) {
    const domain = config.deployAppsDomain;
    const probe = `qm-probe-${randomBytes(4).toString("hex")}.${domain}`;
    void lookup(probe).catch(() => {
      console.warn(
        `[qm] app subdomains are configured but *.${domain} does not resolve (probed ${probe}) — ` +
          `add a wildcard DNS record for *.${domain} pointing at this instance's ingress, or apps will only be reachable at /d/<app>/`,
      );
    });
  }

  if (!config.adminGrants) {
    console.warn(
      "[qm] ADMIN_GRANTS is unset with a durable store — if this deployment has never named an admin, the admin console is unreachable and cannot be unlocked from inside the product; set ADMIN_GRANTS=<email>:org_admin (ignore this if an admin was already promoted in the Users tab).",
    );
  }

  if (config.deployProvider === "docker") {
    void dockerDaemonFailure().then((failure) => {
      if (failure)
        console.warn(
          `[qm] publishing is unavailable: the docker deploy provider is selected but no Docker daemon is reachable from core (${failure}) — make a daemon reachable, or set DEPLOY_PROVIDER to fly or aws`,
        );
    });
  }

  if (!config.backgroundWorkEnabled)
    console.log("[qm] background work disabled; scheduler and runtime loops will not start");

  const startSlack = (account: SlackPluginConfig, slackTenant: string) => {
    const desired = { ...account, ...(config.chatWebUrl ? { chatWebUrl: config.chatWebUrl } : {}) };
    return startSlackPlugin(desired, built.slackCore, slackTenant);
  };

  const slackRuntimeFor = (slackTenant: string) => {
    const base = createSlackRuntimeReconciler({
      startPaused: true,
      load: async () => {
        const status = await built.slackInstallation.status();
        const stored = await built.slackInstallation.get();
        if (stored) {
          if (stored.installId && !managedSlack) return null;
          let receiverFactory:
            | ((staging?: import("./slack/envelope-staging.ts").EnvelopeStaging) => import("@slack/bolt").Receiver)
            | undefined;
          if (stored.installId && managedSlack) {
            receiverFactory = (staging) => managedSlack.receiver(stored.installId!, staging);
          } else if (stored.signingSecret && !stored.appToken) {
            receiverFactory = (staging) => built.slackInstallation.receiver("base", stored.signingSecret!, staging);
          }
          const dynamic = slackPluginConfigFromEnv(
            {
              ...env,
              SLACK_BOT_TOKEN: stored.botToken,
              SLACK_APP_TOKEN: stored.appToken,
              SLACK_EVENTS_MODE: stored.appToken ? "socket" : env.SLACK_EVENTS_MODE,
            },
            receiverFactory,
          );
          if (dynamic && stored.installId) dynamic.installationId = stored.installId;
          return dynamic ? { version: stored.version, config: dynamic } : null;
        }
        if (status.managed) return null;
        if (slackConfig && slackTenant === tenant) return { version: "environment", config: slackConfig };
        return null;
      },
      startPlugin: (desired) => startSlack(desired, slackTenant),
      onError: reportFailureAs("slack plugin reconciliation", undefined, `tenant=${slackTenant}`),
    });

    const personas = new Map<string, { version: string; stop(): Promise<void> }>();
    let running = false;
    let personasListening = false;
    let inFlight: Promise<void> | null = null;
    const reconcilePersonas = async (): Promise<void> => {
      if (!running) return;
      const connected = await built.slackInstallation.listPersonaApps();
      const desired = new Map(connected.filter((a) => a.personaId && a.signingSecret).map((a) => [a.personaId!, a]));
      for (const [personaId, active] of personas.entries()) {
        const next = desired.get(personaId);
        if (!next || next.version !== active.version) {
          personas.delete(personaId);
          await active.stop().catch(reportFailureAs("persona slack stop", undefined, `persona=${personaId}`));
        }
      }
      for (const [personaId, app] of desired) {
        if (!running || personas.has(personaId)) continue;
        const plugin = await startSlack(
          {
            botToken: app.botToken,
            accountId: personaSlackAccount(personaId),
            personaId,
            coreSingleton: false,
            ...(env.PUBLIC_WEB_URL ? { webUiPublicUrl: env.PUBLIC_WEB_URL } : {}),
            receiverFactory: (staging) => built.slackInstallation.receiver(personaId, app.signingSecret!, staging),
          },
          slackTenant,
        );
        if (!running) {
          await plugin.stop().catch(() => {});
          return;
        }
        personas.set(personaId, { version: app.version, stop: plugin.stop });
      }
      personasListening = running;
    };
    const triggerPersonas = (): Promise<void> => {
      if (!running) return Promise.resolve();
      if (inFlight) return inFlight;
      inFlight = reconcilePersonas()
        .catch((error: unknown) => {
          personasListening = false;
          reportFailure("persona slack reconciliation", error, `tenant=${slackTenant}`);
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    };
    const personaRetry = createSweeper(() => (personasListening ? undefined : triggerPersonas()), 5_000, {
      label: "persona slack retry",
    });

    return {
      start() {
        running = true;
        base.start();
        void triggerPersonas();
        personaRetry.start();
      },
      async reconcile() {
        await Promise.all([base.reconcile(), triggerPersonas()]);
      },
      listening: () => base.listening() && personasListening,
      async stop() {
        running = false;
        personasListening = false;
        await personaRetry.stop();
        const active = [...personas.values()];
        personas.clear();
        await Promise.all([base.stop(), ...active.map((a) => a.stop())]);
      },
    };
  };
  const slackRuntime = createTenantSlackRuntimes({
    runtimeFor: slackRuntimeFor,
    tenants: async () => [tenant, ...(await built.sessions.tenantLookup.slackTenants())],
    onError: reportFailureAs("slack tenant discovery", undefined),
  });
  built.slackInstallation.onSet(
    () => void slackRuntime.reconcile().catch(reportFailureAs("slack install start", undefined)),
  );

  const slackAccountRuntimes = envSlackAccountRuntimes(env, tenant, startSlack);

  const slackRuntimes = [slackRuntime, ...slackAccountRuntimes];
  inBootTenant(tenant, () =>
    built.runtime.start({
      resume() {
        built.scheduler.start(1000);
      },
      standDown: () => built.scheduler.stopClaims(),
      openIngress() {
        for (const runtime of slackRuntimes) runtime.start();
      },
      async closeIngress() {
        const stopped = await Promise.allSettled(slackRuntimes.map((runtime) => runtime.stop()));
        const failures = stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
        if (failures.length) throw new AggregateError(failures, "Slack ingress stop failed");
      },
      ingressListening: () => slackRuntimes.every((runtime) => runtime.listening()),
    }),
  );

  return {
    built,
    server,
    releaseInFlightRuns: (fatal?: boolean) => built.runtime.releaseInFlightRuns(fatal),
    async stop({ fatal }: { fatal?: boolean } = {}) {
      draining.abort();
      const deadline = sleep(config.shutdownDrainMs);
      void built.scheduler.stop().catch((e: unknown) => console.error("[qm] scheduler stop failed:", errMessage(e)));
      await built.runtime.stop({
        fatal,
        beforeClose: async () => {
          await deadline;
          frontDoor?.close();
          await web?.events.stop();
          server.close();
          server.closeAllConnections();
        },
      });
    },
  };
}
