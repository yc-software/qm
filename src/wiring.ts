import { z } from "zod";
import { createMergeQuestionStore } from "./auto-pilot/merge-questions.ts";
import type { ReviewRecord } from "./auto-pilot/review.ts";
import { assertReviewFits, reviewRoom } from "./auto-pilot/service.ts";
import type { LoadSample } from "./sandbox/load-probe.ts";
import type { PromptSnapshot } from "./core/orchestrator/prompt-snapshot.ts";
import { onTenantLoad } from "./tenants/cache.ts";
import { loadTenantSettings, TENANT_SETTINGS_REFRESH_MS } from "./tenants/settings.ts";
import { nonDeploymentCredential, withDeploymentCredentials } from "./credentials/deployment-credentials.ts";
import { resolveEmbeddingModel } from "./model/pi-models.ts";
import { createPostgresTeamStore } from "./teams/teams.ts";
import type { DecisionBackend } from "./decisions/decisions.ts";
import { createDecisionHooks, createReplyCheck, routeTurnRuntime } from "./decisions/hooks.ts";
import { createDecisionBackend } from "./decisions/providers.ts";
import { builtInSteerRule, createSteering, STEER_GATEWAY_PROVIDER } from "./decisions/steer.ts";
import { createPostgresDecisionStore, type DecisionStore } from "./decisions/store.ts";
import type { SlackSessionStatusState } from "./slack/session-status.ts";
import {
  availableRuntimeError,
  personalRuntimeAccess,
  requestedRuntimeError,
  type RuntimeDeps,
} from "./api/runtime-config.ts";
import { currentModelRequestContext } from "./model/request-context.ts";
import { slackApprovalCard, slackApprovalCardRoute } from "./slack/approval-cards.ts";
import { createApprovalStore } from "./surfaces/approval-store.ts";
import { createApprovalContinuation, createExpiredApprovalWake } from "./triggers/approval-continuation.ts";
import { createRenderDeployProvider, renderDeploySecrets } from "./deploy/render-deploy-provider.ts";
import { createRenderDeployArtifacts, type StoredRenderDeployCredential } from "./deploy/render-deploy-artifacts.ts";
import { createVaultSecretStores } from "./credentials/vault-secret-store.ts";
import { createEncryptedSecretStore, type SecretStoreFactory } from "./credentials/secret-store.ts";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  createRenderSandbox,
  type StoredRenderCleanup,
  type StoredRenderNamespace,
  type StoredRenderSandbox,
  type StoredRenderScratch,
} from "./sandbox/render-sandbox.ts";
import { createSdkRenderClient } from "./sandbox/render-client.ts";
import { createRenderBase, type StoredRenderBase } from "./sandbox/render-base.ts";
import { createKeychainApprovals, type KeychainApprovals } from "./credentials/keychain-approval.ts";
import { flushErrorReporting } from "../plugins/chassis/src/error-reporting.ts";
import { createAdmittedWork } from "./util/admitted-work.ts";
import { runSessionSmoke } from "./deployment/postdeploy-smoke.ts";
import { loadConnectorSdk } from "./sandbox/connector-sdk.ts";
import { createFlyTunnelManager, parseFlyWireguardPeers } from "./deploy/fly-tunnel-manager.ts";
import type { FlyPeerClaim } from "./deploy/fly-peer-claims.ts";
import { createPostgresNotifyBus } from "./persistence/postgres-notify-bus.ts";
import { createInstallSetting } from "./persistence/install-setting.ts";
import { emitRunReasoning, emitRunText, reasoningKey, type RunStreamEvent } from "./runs/run-stream-events.ts";
import { createPostgresResourceSearch } from "./search/resource-search.ts";
import { createSessionMailbox, type SessionMessage } from "./sessions/session-mailbox.ts";
import type { TaskAckState } from "./slack/task-ack.ts";
import { createLoopIngress, type LoopIngressService, type LoopIngress, type IngressDelivery } from "./loops/ingress.ts";
import { createGmailPushClient } from "./loops/gmail-push.ts";
import { createWatchers, type Watcher } from "./triggers/watchers.ts";
import { watchConnectors } from "./connectors/watch-sources.ts";
import { checkMinutes } from "./connectors/gmail-watch.ts";
import { activePrincipal } from "./api/routes/shared.ts";
import { createGatewayCatalog } from "./model/gateway-catalog.ts";
import { createSuggestedActivityService, type SuggestedActivityProfile } from "./suggestions/activities.ts";
import { createTodoService, type TodoProfile } from "./suggestions/todos.ts";
import { createMemoryTidyService, withMemoryTidy, type MemoryTidyProfile } from "./memory/tidy.ts";
import { createRuntimeService } from "./agent/runtime-control.ts";
import {
  createSessionSyscalls,
  type SessionSyscallsFactory,
  isSubagentThreadRef,
  sessionTreeWorking,
  stoppableRoot,
} from "./sessions/session-syscalls.ts";
import {
  returnSubagentRun,
  settleTreeWakes,
  sweepUnreadMailWakes,
  wakeForUnreadMail,
} from "./sessions/subagent-mail.ts";
import { createMemoryEmbedder, type MemoryEmbedder } from "./model/embeddings.ts";
import { configRouteOptions, createModelRoutes, type ModelRoutes } from "./model/model-route.ts";
import { createPassiveChannelCapture } from "./memory/passive-channel-capture.ts";
import { createSemanticMemory } from "./memory/semantic-memory.ts";
import { createPostgresBrokerSessions, type BrokerSessionStore } from "./auth/broker-sessions.ts";
import { createDirectFileUploads, type DirectFileUploads } from "./files/direct-file-upload.ts";
import { createPostgresFileUploadStore } from "./files/file-upload-store.ts";
import {
  createSandboxResources,
  type SandboxResource,
  type SandboxDefault,
  type SandboxResources,
} from "./sandbox/sandbox-resources.ts";
import { createModelVerifier, type ModelVerifier } from "./model/model-verification.ts";
import { createAwsRoleBroker, type AwsRoleBroker } from "./auth/aws-role-broker.ts";
import type { SessionShare, SessionShareStore } from "./sessions/session-share.ts";
import { createModelOverlayStore } from "./model/model-overlay-store.ts";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { StagedEnvelope } from "./slack/envelope-staging.ts";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  baseModelProviders,
  companySubscriptionAuth,
  configuredModel,
  providerKeysPresent,
  type Config,
} from "./config.ts";
import { enabledSandboxBackends, superserveGenerationKey } from "./sandbox/sandbox-settings.ts";
import { actorAssertionActive, createIdentityService, type DeactivationRecord } from "./identity/identity-service.ts";
import { createPrincipalLinkService, type PrincipalLinkService } from "./identity/principal-links.ts";
import { createPostgresUserStore } from "./identity/user-store.ts";
import type { SlackAccountLink, ComposioReturn } from "./api/routes/composio.ts";
import { installPrincipalLinks } from "./directory/person.ts";
import type { ExternalMember } from "./identity/external-members.ts";
import { resendMailer } from "../plugins/chassis/src/resend.ts";
import { configStoreMaps, createConfigStore } from "./resolution/config-store.ts";
import { createResolutionService } from "./resolution/resolution-service.ts";
import { createAclStore } from "./acl/acl-store.ts";
import { createPostgresGrantStore } from "./acl/postgres-grant-store.ts";
import { createSkillStore, type SkillStore, type Skill } from "./skills/skill-store.ts";
import { createSkillPackStore, type SkillPack } from "./skills/skill-pack-store.ts";
import { createSkillBundleStore, type SkillBundle } from "./skills/skill-bundle-store.ts";
import { createGitFetcher, PACK_LIMITS, packFetcherByKind, resolvePackAuth } from "./skills/pack-fetcher.ts";
import { readSeedSkills } from "./skills/seed.ts";
import { deployRecords, type SecretFields } from "./deploy/deploy-secrets.ts";
import { createPostgresMap, createPostgresMapFactory, type DurableMap } from "./persistence/durable-map.ts";
import type { PersistedUiState, UiStateStore } from "./surfaces/ui-state.ts";
import { slackUserClientFactory } from "./loops/sources/slack.ts";
import { createPersonalTokenStore, type PersonalTokenStore } from "./auth/personal-token.ts";
import { configurePgCaTrust, configurePgPooling } from "./persistence/pg-pool.ts";
import { configurePublicFetch } from "./util/network.ts";
import { createPostgresLeaderLease, type LeaderLease } from "./persistence/leader-lease.ts";
import { createPostgresAdvisoryLock, type AdvisoryLock } from "./persistence/advisory-lock.ts";
import type { AppPinsDoc } from "./deploy/app-pins.ts";
import type {
  CommandApprovalGrant,
  Destination,
  PendingApprovalRecord,
  ScopeId,
  Session,
  TurnRequest,
  TurnResult,
} from "./types.ts";
import type { Cron, Monitor, Webhook } from "./triggers/types.ts";
import type { Loop, LoopItem, LoopOutput, ShipGrant } from "./loops/types.ts";
import type { SurfaceContextRequest } from "./reach/reach.ts";
import { personalScope, scopeId } from "./types.ts";
import { narrowEgressPolicies } from "./resolution/egress-policy.ts";
import { createPostgresAuditLog } from "./admin/postgres-audit-log.ts";
import { recordAuditManyInBinding } from "./audit/audit-log.ts";
import { createPostgresAppPageViewLog, type AppPageViewLog } from "./deploy/page-views.ts";
import type { BudgetTracker } from "./ratelimit/budget.ts";
import { createPostgresBudgetTracker } from "./ratelimit/postgres-budget.ts";
import { createCronStore, type CronStore } from "./cron/cron-store.ts";
import { createPostgresCronFireStore } from "./cron/fire-store.ts";
import { createLoopStore } from "./loops/loop-store.ts";
import { createLoopItemLedger } from "./loops/item-ledger.ts";
import { createPostgresLedgerEventBus, type LedgerEventBus } from "./loops/ledger-events.ts";
import { createInboxPass } from "./loops/verdict/pass.ts";
import { createConversationFetcher, createSourceClients } from "./loops/verdict/fetch.ts";
import { createDiscoverer } from "./loops/verdict/discover.ts";
import { createInboxRealtime } from "./loops/inbox-realtime.ts";
import { createLoopOutputStore } from "./loops/output-store.ts";
import { createShipGrantStore } from "./loops/ship-grant-store.ts";
import { createLoopFireService, type LoopFireService } from "./loops/loop-fire.ts";
import type { LoopServiceDeps } from "./api/routes/loops.ts";
import { createPostgresDeliveryStore } from "./delivery/postgres-delivery-store.ts";
import { createSlackDeliveryJobs } from "./slack/delivery-jobs.ts";
import { wireRunResultDeliveries } from "./delivery/run-result-delivery.ts";
import { adminSessionUrl } from "./util/admin-links.ts";
import { isUuid } from "../plugins/chassis/src/uuid.ts";
import { withWebTranscriptDeliveries } from "./delivery/web-transcript-delivery.ts";
import { createDeliveryRelay } from "./delivery/relay.ts";
import { signInMembers, withSignInMembers } from "./directory/sign-in-members.ts";
import { withOffChatRecipients } from "./delivery/off-chat-delivery.ts";
import { createPostgresDirectoryStore } from "./directory/postgres-directory-store.ts";
import { createPostgresEnvironmentStore } from "./environments/environment-store.ts";
import {
  createIdempotencyStore,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "./idempotency/idempotency-store.ts";
import { createScheduler, type Scheduler } from "./cron/scheduler.ts";
import { createPgBossCronQueue } from "./cron/job-queue.ts";
import { createWebhookStore, type WebhookHistory } from "./webhooks/webhook-store.ts";
import { createConnectionWake, type ConnectionWake } from "./connectors/connection-wake.ts";
import { createWebhookReceiver, type WebhookReceiver } from "./webhooks/webhook-receiver.ts";
import {
  createDeployStore,
  deployTouchDebounceMs,
  type PublishedApp,
  type AppDraft,
  type AppThumbnail,
} from "./deploy/deploy-store.ts";
import { viewerIdentityKey } from "./deploy/access-token.ts";
import { appCredentialGrants, appCredentialSlugs } from "./deploy/app-credentials.ts";
import { createDockerDeployProvider } from "./deploy/docker-deploy-provider.ts";
import { createAwsDeployProvider, type StoredDeployBody } from "./deploy/aws-deploy-provider.ts";
import { createFlyDeployProvider, flyConfigSecrets } from "./deploy/fly-deploy-provider.ts";
import { createPorterDeployProvider, type StoredPorterDeployBody } from "./deploy/porter-deploy-provider.ts";
import {
  createE2bDeployProvider,
  E2B_DEPLOY_IDLE_TIMEOUT_SEC,
  e2bDeploySecrets,
} from "./deploy/e2b-deploy-provider.ts";
import type { DeployProvider } from "./deploy/deploy-provider.ts";
import { createDeployService } from "./deploy/deploy-service.ts";
import {
  createCanReadScope,
  createCanManageScope,
  createCanWriteScope,
  createCanWriteAnyScope,
  createCurrentScopeMembers,
  createIsCurrentSharedScopeMember,
  createManagesArtifactHome,
  currentSharedScopesOf,
  currentTeamMemberships,
  rosterAdmits,
  type CanReadScope,
  type CanManageScope,
  type ManagesArtifactHome,
} from "./resolution/scope-membership.ts";
import { ambientWakeReaches, withAmbientWakes } from "./resolution/ambient-wake.ts";
import type { DeployGitArchive } from "./deploy/deploy-git-store.ts";
import type { MemoryService } from "./memory/memory-service.ts";
import { createRegistryMemoryService } from "./memory/registry-memory.ts";
import type { AddressFetch } from "./util/network.ts";
import {
  createMemoryRegistryStore,
  MEMORY_REGISTRY_TABLE,
  type MemoryRegistry,
  type MemoryRegistryStore,
} from "./memory/registry.ts";
import { createPostgresMemoryService } from "./memory/postgres-memory-service.ts";
import { createMcpServerStore, type StoredMcpServer } from "./mcp/mcp-server-store.ts";
import { createMcpToolService, mcpServerAuth } from "./mcp/mcp-tool-service.ts";
import { createMcpClient } from "./mcp/mcp-client.ts";
import { createMcpPackFetcher } from "./skills/mcp-pack-fetcher.ts";
import {
  createLocalBlobTransferStore,
  createS3BlobTransferStore,
  type BlobTransferStore,
} from "./persistence/blob-transfer.ts";
import {
  createLocalDurableByteStore,
  createS3DurableByteStore,
  type DurableByteStore,
} from "./files/durable-byte-store.ts";
import type { FileArtifactStore } from "./files/file-artifact-store.ts";
import { createPostgresFileArtifactStore } from "./files/postgres-file-artifact-store.ts";
import { createAwsSandbox, type StoredMicrovm } from "./sandbox/aws-sandbox.ts";
import { createLocalSandbox } from "./sandbox/local-sandbox.ts";
import { createSpritesSandbox, type StoredSprite } from "./sandbox/sprites-sandbox.ts";
import { createSmolmachinesSandbox, type StoredSmolmachinesSandbox } from "./sandbox/smolmachines-sandbox.ts";
import { createAgent37Sandbox } from "./sandbox/agent37-sandbox.ts";
import { buildSandboxProviders } from "./sandbox/sandbox-providers.ts";
import {
  createConfigEpochResolver,
  createSuperserveSandbox,
  type StoredConfigEpoch,
  type StoredSuperserveSandbox,
} from "./sandbox/superserve-sandbox.ts";
import { createSdkSuperserveClient } from "./sandbox/superserve-client.ts";
import { createE2bSandbox, E2B_TEMPLATE_TOOLS, type StoredE2bSandbox } from "./sandbox/e2b-sandbox.ts";
import { createSdkE2bClient, type E2bClient } from "./sandbox/e2b-client.ts";
import {
  createManagedAgentsSandbox,
  QM_TEMPLATE_TOOLS,
  type StoredManagedAgentsSandbox,
} from "./sandbox/managed-agents-sandbox.ts";
import { createSdkManagedAgentsClient } from "./sandbox/managed-agents-client.ts";
import { s3Client } from "./persistence/s3.ts";
import { createS3SnapshotStore } from "./sandbox/home-snapshot.ts";
import { createModalSandbox, type StoredModalSandbox } from "./sandbox/modal-sandbox.ts";
import { createSdkModalClient } from "./sandbox/modal-client.ts";
import { tenantModalClient, tenantSandboxChoice, tenantSuperserveSandbox } from "./sandbox/tenant-sandbox-shape.ts";
import { createPorterSandbox } from "./sandbox/porter-sandbox.ts";
import { createSandboxRouter, type SandboxBackends } from "./sandbox/sandbox-routing.ts";
import {
  upgradeLegacySandboxes,
  legacySandboxBackendForScope,
  type LegacyRoute,
} from "./sandbox/sandbox-resource-upgrade.ts";
import { effectiveEgressEnforcement, type Sandbox } from "./sandbox/sandbox.ts";
import { withOperatorTokenFallback } from "./credentials/connector-token.ts";
import {
  createAwsSecretsManagerSource,
  createEnvSecretSource,
  createLayeredSecretSource,
} from "./credentials/secret-source.ts";
import { credentialRequestHeaders } from "./credentials/credential-injection.ts";
import {
  createKeychain,
  type ConnectorTokenStore,
  type OAuthToken,
  type Keychain,
  type KeychainAsk,
  type KeychainCredential,
  type KeychainGrant,
  type ServiceCredentialStore,
} from "./credentials/keychain.ts";
import {
  fireAskResolution,
  fireDropResolution,
  createAskExpirySweep,
  type DropResolution,
} from "./triggers/keychain-ask.ts";
import { createSecretDropStore, type SecretDropStore } from "./credentials/secret-drop.ts";
import {
  createFeatureFlagStore,
  enabledPeople,
  externalAppSharingAllowed,
  type FeatureFlagRecord,
  type FeatureFlagStore,
} from "./feature-flags.ts";
import {
  keychainRowPath,
  makeRefresh,
  withPublicOAuthClients,
  type OAuthClientResolver,
  type OAuthState,
} from "./connectors/oauth.ts";
import {
  createConnectorClientResolver,
  deriveConnectorKey,
  type SecretKey,
} from "./connectors/connector-client-store.ts";
import {
  createBrowserSessionStore,
  type BrowserSessionStore,
  type StoredBrowserSession,
} from "./connectors/browser-session-store.ts";
import type { CredentialUsageSink } from "./admin/credential-usage-sink.ts";
import { createPostgresCredentialUsageSink } from "./admin/postgres-credential-usage-sink.ts";
import type { EgressAuditSink } from "./admin/egress-audit-sink.ts";
import { createPostgresEgressAuditSink } from "./admin/postgres-egress-audit-sink.ts";
import { createConsentLinkStore, type ConsentLinkStore, type ConsentLinkRecord } from "./connectors/consent-link.ts";
import { createOAuthFlowStore, type OAuthFlowStore } from "./connectors/oauth-flow-store.ts";
import {
  createCustomProviderStore,
  createModelCredentialStore,
  type ModelCredentialStore,
} from "./model/model-credential-store.ts";
import { refreshChatGPTTokens, refreshClaudeTokens } from "./model/subscription-oauth.ts";
import { createUserModelCredentialStore } from "./model/user-model-credential-store.ts";
import { type ModelGatewayTransportConfig, setProviderBaseUrls } from "./model/provider-endpoints.ts";
import { KEYLESS_ENDPOINT, setCustomProviders } from "./model/custom-providers.ts";
import { createPostgresSessionStore } from "./sessions/postgres-session-store.ts";
import { bootTenant, inBootTenant, tenancyBooted } from "./tenants/boot.ts";
import { createPostgresToolOutputStore } from "./sessions/tool-output.ts";
import { EPHEMERAL_SESSION_TTL_MS, LLM_CAPTURE_RETENTION_MS, type SessionStore } from "./sessions/session-store.ts";
import { keychainCompanyChatGPTAuth, type CompanyChatGPTAuth } from "./model/company-chatgpt-auth.ts";
import { keychainEnvCredential } from "./credentials/keychain-env-credential.ts";
import { gitCredentialHost } from "./credentials/personal-git.ts";
import { GIT_HTTP_BROKER_PREFIX } from "./api/git-http-broker.ts";
import { trimTrailingSlashes } from "./util/text.ts";
import { createAgent, agentConfigOptions, oneShot } from "./agent/agent-run.ts";
import {
  effectiveChatSetting,
  hydrateRuntimeCandidates,
  readChatRuntimeSettings,
  resolveRuntimeChoice,
  withResolvedRuntime,
} from "./agent/runtime-choice.ts";
import { selectableModelCatalog } from "./model/model-catalog.ts";
import type { Agent, RuntimeChoice, SessionRoute } from "./agent/agent.ts";
import { createSecurityScreenProxy, type SecurityScreener } from "./security/security-screener.ts";
import { createMemoryStrategy } from "./memory/strategy.ts";
import { createOrchestrator, egressClaimAllowingControlPlane, type OrchestratorDeps } from "./core/orchestrator.ts";
import {
  mintCapabilityToken,
  hydrateCapabilityMembers,
  CAPABILITY_TTL_MS,
  CREDENTIAL_BROKER_AUD,
  APP_CREDENTIAL_TTL_MS,
  EGRESS_PROXY_AUD,
} from "./auth/capability-token.ts";
import { createControlService } from "./api/control-service.ts";
import { createPostgresRunStore } from "./runs/postgres-run-store.ts";
import { ambientTenant, boundTenant, type Tenant, withTenant } from "./tenants/context.ts";
import { claimThenBind } from "./tenants/claim.ts";
import { expireStaleApprovals } from "./core/approval-requester.ts";
import type { RunSignalStore } from "./runs/run-signal-store.ts";
import { createPostgresRunSignalStore } from "./runs/postgres-run-signal-store.ts";
import { isTerminal, type EnqueueInput, type EnqueueResult, type Run, type RunStore } from "./runs/run-store.ts";
import { createRunPreemption, createWorker, SHUTDOWN_RELEASE_MS } from "./runs/worker.ts";
import {
  createNoopInstanceRegistry,
  createPostgresInstanceRegistry,
  type InstanceRegistry,
} from "./runs/instance-registry.ts";
import { createDrainController, type BackgroundServices, type DrainController } from "./runs/drain.ts";
import { createReaper, REAPER_LEASE_KEY, type Reaper } from "./runs/reaper.ts";
import { createSweeper as createUntrackedSweeper } from "./util/sweeper.ts";
import { createPostgresProcessRegistry } from "./processes/process-registry.ts";
import { createSessionWork } from "./sessions/session-work.ts";
import { createSharedChats } from "./sessions/shared-chat.ts";
import { createProcessReaper, createReaperKillHook, type ProcessReaper } from "./processes/process-reaper.ts";
import { claimBarredBotJobs, createJobComputerSweep, createJobWarmSweep } from "./processes/job-computers.ts";
import { createMonitorStore } from "./monitors/monitor-store.ts";
import { createMonitorPoller } from "./monitors/monitor-poller.ts";
import { createHarnessSessions, type HarnessSession, type HarnessSessions } from "./harness/harness-sessions.ts";
import {
  createSessionArchives,
  sweepExpiredArchives,
  type ArchiveExpiry,
  type SessionArchives,
} from "./harness/session-archive.ts";
import { createSkillSyncEngine } from "./skills/skill-sync-engine.ts";
import { supportsProcessSessions, type SandboxHandle } from "./sandbox/sandbox.ts";
import { finishProcessCredentials } from "./credentials/execute-files.ts";
import { createTurnStream } from "./runs/turn-stream.ts";
import type { SessionStateBus } from "./runs/session-state-bus.ts";
import { createPostgresSessionStateBus } from "./runs/postgres-session-state-bus.ts";
import {
  createNoticeSender,
  watchReplyNotices,
  withMentionNotices,
  type AddressedReplyNotice,
} from "./notifications/reply-notifications.ts";
import { createApnsPush, type ApnsDeviceRecord, type ApnsPush, type WebActivityRecord } from "./notifications/apns.ts";
import type { RunActivityStore } from "./runs/run-activity-store.ts";
import { createPostgresRunActivityStore } from "./runs/postgres-run-activity-store.ts";
import { createApp, type App } from "./api/app.ts";
import type { AppDeps } from "./api/app-types.ts";
import { startSession } from "./api/start-session.ts";
import { createSwarmStore, type SwarmStorage } from "./swarms/swarm-store.ts";
import { createSwarmService } from "./swarms/swarm-service.ts";
import { createSlackCoreClient, type SlackCoreClient } from "./api/slack-core-client.ts";
import { createSurfaceContextPuller } from "./api/surface-context-puller.ts";
import { createEngagedRegistry } from "./wake/engaged-registry.ts";
import { createWakeSweep, type WakeSweep } from "./wake/sweep.ts";
import { createPostgresSurfaceCache, type SurfaceCache } from "./surface-cache/surface-cache.ts";
import { createPostgresChannelPolicyStore, type ChannelPolicyStore } from "./surface-cache/channel-policy-store.ts";
import {
  createPostgresAmbientJudgmentStore,
  type AmbientJudgmentStore,
} from "./surface-cache/ambient-judgment-store.ts";
import { createPostgresAckEmojiPickStore, type AckEmojiPickStore } from "./surface-cache/ack-emoji-pick-store.ts";
import {
  CODEX_SUBSCRIPTION_PROVIDER,
  companyModelId,
  defaultModel,
  resolveDeploymentModel,
  modelSupported,
} from "./model/pi-models.ts";
import { createAdminService, parseAdminGrants } from "./admin/admin-service.ts";
import { createPgPool } from "./persistence/pg-pool.ts";
import { createSelfServe, provisionerSigningKey, provisionWorkspace, type SelfServe } from "./tenants/self-serve.ts";
import { createAdminGrantStore } from "./admin/admin-grant-store.ts";
import { createPostgresAdminGrantStore } from "./admin/postgres-admin-grant-store.ts";
import { createPersonaHandover } from "./personas/persona-handover.ts";
import { createPersonaService } from "./personas/persona-service.ts";
import { createPostgresPersonaStore } from "./personas/persona-store.ts";
import { recordErrorInBinding, withErrorReporting, type ErrorEvent } from "./admin/error-log.ts";
import { createInvitationReceipts, createPostgresReplayDedupe, type ReplayDedupe } from "./auth/replay-dedupe.ts";
import { emptyDeploymentLayer, loadDeploymentLayer, type BrokeredLayerTool } from "./deployment/load-layer.ts";
import {
  createDeploymentLayerStore,
  DEPLOYMENT_LAYER_CHANNEL,
  LAYER_CREATED_BY,
  LAYER_REVIEWER,
  type DeploymentLayerStore,
  type StoredDeploymentLayer,
} from "./deployment/deployment-layer-store.ts";
import { createPostgresErrorLog } from "./admin/postgres-error-log.ts";
import { errMessage, reportFailure, reportFailureAs, swallowAs } from "./util/errors.ts";
import { sleep, withTimeout } from "./util/async.ts";
import { createSlackInstallationStore, type SlackInstallationStore } from "./surfaces/slack-installation.ts";
import { createSurfaceRegistry } from "./surfaces/registry.ts";
import { createSlackSurface } from "./surfaces/slack/adapter.ts";
import { createGenericChatSurface } from "./surfaces/generic-chat/adapter.ts";
import { createGenericChatInbound, signedGenericChatHandler } from "./surfaces/generic-chat/inbound.ts";
import { GENERIC_CHAT_CLAIM_MS, createGenericChatClient } from "./surfaces/generic-chat/client.ts";
import { DISCORD_HOST, createDiscordClient } from "./surfaces/discord/client.ts";
import { createDiscordIntegration } from "./surfaces/discord/integration.ts";
import { ANDO_HOST, createAndoClient } from "./surfaces/ando/client.ts";
import { createAndoInbound } from "./surfaces/ando/inbound.ts";
import { TEAMS_HOST, createTeamsClient } from "./surfaces/teams/client.ts";
import { createTeamsInbound } from "./surfaces/teams/inbound.ts";
import { genericChatSender } from "./surfaces/generic-chat/outbound.ts";
import { createGenericChatTurns } from "./surfaces/generic-chat/turns.ts";
import { createGenericChatApprovals, genericChatApprovalCardRoute } from "./surfaces/generic-chat/approvals.ts";
import { createGenericChatNotices, genericChatRunNotice } from "./surfaces/generic-chat/notices.ts";
import { GENERIC_CHAT, genericChatOrganizationBearer } from "./surfaces/generic-chat/protocol.ts";
import { automationDestination } from "./core/turn-origin.ts";
import { loadPersonalModelAuth } from "./core/individual-auth-routing.ts";
import { type probeModel, type ProviderKeys } from "./model/model-runtime.ts";
import type { InProcessApi } from "./tools/self-api.ts";

export interface Runtime {
  start(services?: BackgroundServices): void;
  stop(opts?: { beforeClose?: () => Promise<void>; fatal?: boolean }): Promise<void>;
  releaseInFlightRuns(fatal?: boolean): Promise<void>;
}

export function stopWithBackstop(
  runtime: Pick<Runtime, "stop" | "releaseInFlightRuns">,
  shutdownDrainMs: number,
  label: string,
  fatal = false,
): void {
  const hardExit = setTimeout(() => {
    console.error(`[${label}] drain overran; releasing in-flight leases before forced exit`);
    void Promise.race([runtime.releaseInFlightRuns(fatal), sleep(SHUTDOWN_RELEASE_MS, { unref: true })]).finally(
      async () => {
        await flushErrorReporting();
        process.exit();
      },
    );
  }, shutdownDrainMs + SHUTDOWN_RELEASE_MS);
  hardExit.unref();
  void runtime.stop({ fatal }).then(
    async () => {
      await flushErrorReporting();
      clearTimeout(hardExit);
      process.exit();
    },
    (e: unknown) => {
      console.error(`[${label}] graceful stop failed: ${errMessage(e)}`);
      clearTimeout(hardExit);
      void Promise.race([runtime.releaseInFlightRuns(fatal), sleep(SHUTDOWN_RELEASE_MS, { unref: true })]).finally(
        async () => {
          await flushErrorReporting();
          process.exit(1);
        },
      );
    },
  );
}

export interface Core extends ReturnType<typeof coreSettings>, AppDeps {
  personalTokens: PersonalTokenStore;
  auditResourcePage: ReturnType<typeof createPostgresAuditLog>["resourcePage"];
  checkReadiness: (signal: AbortSignal) => Promise<void>;
  drain: DrainController;
  suggestedActivities?: ReturnType<typeof createSuggestedActivityService>;
  todos?: ReturnType<typeof createTodoService>;
  app: App;
  brokeredTools: readonly BrokeredLayerTool[];
  deploymentLayerStore: DeploymentLayerStore;
  deploymentLayerReady: () => Promise<unknown>;
  sessionSyscalls: SessionSyscallsFactory;
  runtime: Runtime;
  connectorTokens: ConnectorTokenStore;
  slackInstallation: SlackInstallationStore;
  discordTenantAdmin: ReturnType<typeof createDiscordIntegration>["admin"];
  resolveClient: OAuthClientResolver;
  consentLinks: ConsentLinkStore;
  oauthFlows: OAuthFlowStore;
  secretDrops: SecretDropStore;
  modelGatewayTransport?: ModelGatewayTransportConfig;
  modelRoutes: ModelRoutes;
  modelVerifier: ModelVerifier;
  inProcessApi?: InProcessApi;
  memoryRegistry: MemoryRegistryStore;
  scheduler: Scheduler;
  loops: LoopServiceDeps;
  webhookReceiver: WebhookReceiver;
  genericChatEvents?: ReturnType<typeof signedGenericChatHandler>;
  andoEvents: ReturnType<typeof createAndoInbound>["handle"];
  teamsActivities: ReturnType<typeof createTeamsInbound>["handle"];
  baseModelDefault: string;
  connectionWake: ConnectionWake;
  loopIngress: LoopIngressService;
  watchers: ReturnType<typeof createWatchers>;
  harness: HarnessSessions;
  sessionArchives?: SessionArchives;
  gmailPubSub?: Config["gmailPubSub"];
  composioWebhookSecret?: string;
  budget: BudgetTracker | undefined;
  credentialUsage: CredentialUsageSink;
  idempotency: IdempotencyStore;
  egressAudit: EgressAuditSink;
  principalLinks: PrincipalLinkService;
  slackAccounts: DurableMap<SlackAccountLink>;
  appPins: DurableMap<AppPinsDoc>;
  composioReturns: DurableMap<ComposioReturn>;
  keychain?: Keychain;
  serviceCreds: ServiceCredentialStore;
  keychainApprovals?: KeychainApprovals;
  fireAskResolution?: (ask: KeychainAsk, grant?: KeychainGrant) => Promise<unknown>;
  fireDropResolution?: (drop: DropResolution) => Promise<unknown>;
  memory: MemoryService;
  sandboxResources: SandboxResources;
  blobTransfer: BlobTransferStore;
  fileUploads?: DirectFileUploads;
  featureFlags: FeatureFlagStore;
  decisions: DecisionStore;
  replayDedupe: ReplayDedupe;
  invitationReceipts: ReturnType<typeof createInvitationReceipts>;
  selfServe?: SelfServe;
  brokerSessions?: BrokerSessionStore;
  appPageViews?: AppPageViewLog;
  browserSessionStore?: BrowserSessionStore;
  uiState: UiStateStore;
  sessionShares: SessionShareStore;
  sessionShareBytes: DurableByteStore;
  apns?: ApnsPush;
  slackCore: SlackCoreClient;
}

function controlPlaneOpts(config: Config) {
  return {
    signingSecret: config.signingSecret,
    capabilitySecret: config.capabilitySecret,
    apiBaseUrl: config.apiBaseUrl,
  };
}

function coreSettings(config: Config, sandbox: Sandbox, drain: DrainController) {
  const smoke =
    config.backgroundDeploymentId && config.backgroundWorkEnabled ? config.backgroundDeploymentId : undefined;
  return {
    production: config.production,
    deploymentControlSecret: smoke && config.deploymentControlSecret,
    deploymentLiveSmoke: smoke
      ? {
          deploymentId: smoke,
          superseded: () => !drain.canClaim(),
          run: () => runSessionSmoke(config, `http://127.0.0.1:${config.port}`),
        }
      : undefined,
    allowUnauthenticatedCore: config.allowUnauthenticatedCore,
    spendExportToken: config.spendExportToken,
    signingSecret: config.signingSecret,
    signingSecretPrevious: config.signingSecretPrevious,
    capabilitySecret: config.capabilitySecret,
    capabilitySecretPrevious: config.capabilitySecretPrevious,
    capabilityTokenCompression: config.capabilityTokenCompression,
    portalIdentitySecret: config.portalIdentitySecret,
    trustedOidcIssuer: config.trustedOidcAdminIssuer,
    requireSignedPortalIdentity: config.requireSignedPortalIdentity,
    brandingDefault: config.brandingDefault,
    companySubscriptionAuth: companySubscriptionAuth(config),
    slackEventsPort: config.slackEventsPort,
    apiBaseUrl: config.apiBaseUrl,
    publicUrl: config.publicUrl,
    portalUrl: config.publicWebUrl,
    emailAuthPrincipals: config.emailAuthPrincipals,
    emailAuthDomain: config.emailAuthDomain,
    slackAllowFrom: config.slack && (config.slack.allowFrom ?? []),
    deployDialTimeoutMs: config.deployDialTimeoutMs,
    deployGateSecret: config.awsDeploy.gateSecret,
    deployAppsSessionSecret: config.deployAppsSessionSecret,
    deployAppsLoginUrl: config.deployAppsLoginUrl,
    deployAppsLoginPath: config.deployAppsLoginPath,
    sandboxBackend: sandbox.profile.backend,
    egressDeclaredEnforcement: sandbox.profile.egressEnforcement ?? "none",
    egressEnforcement: effectiveEgressEnforcement(sandbox.profile, config),
    egressControlPlaneConfigured: Boolean(config.signingSecret && config.apiBaseUrl),
    loopSlackClient: slackUserClientFactory(config.slack?.apiUrl),
  };
}

const MEMORY_CAPTURE_ENTRY_WINDOW = 2_000;

export function buildApp(
  config: Config,
  overrides: {
    securityScreener?: SecurityScreener;
    decisionBackend?: DecisionBackend;
    credentialBrokers?: Record<string, AwsRoleBroker>;
    modelCredentialFetch?: typeof fetch;
    memoryRegistryFetch?: AddressFetch;
    modelVerificationProbe?: typeof probeModel;
    agent?: Agent;
    canClaimRuns?: () => boolean;
  } = {},
): Core {
  const admittedWork = createAdmittedWork();
  let turnWaitShutdown = new AbortController();
  const createSweeper: typeof createUntrackedSweeper = (work, interval, options) =>
    createUntrackedSweeper(() => admittedWork.run(work), interval, options);
  const databaseUrl = config.databaseUrl;
  if (!databaseUrl) throw new Error("DATABASE_URL is required: QM keeps all state in Postgres");
  const connectorSecretKey = config.connectorSecretKey;
  if (!connectorSecretKey) throw new Error("CONNECTOR_SECRET_KEY is required");
  configurePgPooling({
    databaseUrl,
    ...(config.databasePoolUrl ? { poolUrl: config.databasePoolUrl } : {}),
    ...(config.databasePoolCaCert ? { caCert: config.databasePoolCaCert } : {}),
    ...(config.databasePoolProcesses ? { processes: config.databasePoolProcesses } : {}),
    workers: config.workers,
  });
  configurePgCaTrust({
    ...(config.databaseCaCert ? { cert: config.databaseCaCert } : {}),
    ...(config.databaseCaCertFile ? { certFile: config.databaseCaCertFile } : {}),
  });
  configurePublicFetch(config.privateNetworkAllowedOrigins);
  const reusedConnectorKey = [
    ["CORE_SIGNING_SECRET", config.signingSecret],
    ["CAPABILITY_SECRET", config.capabilitySecret],
    ["PORTAL_IDENTITY_SECRET", config.portalIdentitySecret],
    ["CORE_SIGNING_SECRET_PREVIOUS", config.signingSecretPrevious],
    ["CAPABILITY_SECRET_PREVIOUS", config.capabilitySecretPrevious],
  ].find(([, value]) => connectorSecretKey === value)?.[0];
  if (reusedConnectorKey) {
    throw new Error(`CONNECTOR_SECRET_KEY must differ from ${reusedConnectorKey}`);
  }
  mkdirSync(config.dataDir, { recursive: true });

  const membership: {
    canReadScope?: CanReadScope;
    canManageScope?: CanManageScope;
    canUseSandboxScope?: CanManageScope;
    managesArtifactHome?: ManagesArtifactHome;
  } = {};
  const acl = createAclStore(createPostgresGrantStore(databaseUrl), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const pgArtifactMap = createPostgresMapFactory(databaseUrl);
  const artifactMap = <T>(table: string, indexedFields?: readonly Extract<keyof T, string>[]): DurableMap<T> =>
    pgArtifactMap.map<T>(table, indexedFields);
  const harnessStore = artifactMap<HarnessSession>("harness_sessions", ["ownerScopeId"]);
  const processMap = <T>(table: string): DurableMap<T> =>
    createPostgresMap<T>(pgArtifactMap.pool, table, [], { tenanted: false });
  setProviderBaseUrls(config.providerBaseUrls);
  const unknownGatewayModels = Object.keys(config.modelGateway?.models ?? {}).filter(
    (id) => !resolveDeploymentModel(id),
  );
  if (unknownGatewayModels.length) {
    throw new Error(`MODEL_GATEWAY_MODELS contains unsupported models: ${unknownGatewayModels.join(", ")}`);
  }
  const gatewayCatalog = config.modelGateway
    ? createGatewayCatalog(
        { ...config.modelGateway, actorKey: config.capabilitySecret },
        overrides.modelCredentialFetch,
      )
    : undefined;
  const gatewayTransport = gatewayCatalog?.transport;
  const directProviderAvailability = providerKeysPresent(config);
  const secretStore: SecretStoreFactory = config.vault
    ? createVaultSecretStores(config.vault)
    : createEncryptedSecretStore;
  const directModelCredentials = createModelCredentialStore({
    backing: artifactMap("model_credentials"),
    keyMaterial: connectorSecretKey,
    secrets: secretStore,
    fallback: {
      ...(config.anthropicApiKey ? { anthropic: config.anthropicApiKey } : {}),
      ...(config.openaiApiKey ? { openai: config.openaiApiKey } : {}),
      ...(config.openrouterApiKey ? { openrouter: config.openrouterApiKey } : {}),
    },
  });
  const modelCredentials: ModelCredentialStore = {
    ...directModelCredentials,
    async availability() {
      await gatewayCatalog?.refresh();
      const direct = await directModelCredentials.availability();
      return {
        ...direct,
        ...(directProviderAvailability.codexOAuth ? { codexOAuth: true } : {}),
        ...(config.claudeAuthCredential ? { anthropic: true } : {}),
        modelIds: new Set(Object.keys((await modelRoutes.companyGateway())?.models ?? {})),
      };
    },
  };
  const ownModelProviders = async (): Promise<ReadonlySet<string>> =>
    new Set(
      (await directModelCredentials.statuses())
        .filter((status) => status.source === "admin" && status.configured)
        .map((status) => status.provider),
    );
  const advisoryLock: AdvisoryLock = createPostgresAdvisoryLock(pgArtifactMap.pool);
  const users = createPostgresUserStore(databaseUrl);
  const principalLinks = createPrincipalLinkService(users, advisoryLock);
  installPrincipalLinks(principalLinks);
  const identity = createIdentityService(artifactMap<DeactivationRecord>("deactivated_principals"), {
    directorySyncProtected: config.emailAuthPrincipals,
    externalMembers: artifactMap<ExternalMember>("external_members"),
    principalLinks,
  });
  const leaderLease: LeaderLease = createPostgresLeaderLease(pgArtifactMap.pool);
  const configStore = createConfigStore(config.orgId, {
    ...configStoreMaps(artifactMap),
    defaultSecurityPosture: config.securityPosture,
    defaultSharingPosture: config.sharingPosture,
    connectorSecretKey,
    secrets: secretStore,
    trustedOutsiders: createInstallSetting(pgArtifactMap.pool, "trusted_slack_outsiders", (value) =>
      z.array(z.string()).parse(value ?? []),
    ),
  });
  const skillPacks = createSkillPackStore({ backing: artifactMap<SkillPack>("skill_packs") });
  const skillBundles = createSkillBundleStore({ backing: artifactMap<SkillBundle>("skill_bundles") });
  const featureFlags = createFeatureFlagStore(artifactMap<FeatureFlagRecord>("feature_flags"), {
    memberTeams: (person, ids) => currentTeamMemberships({ identity, teams }, person, ids),
  });
  const teams: ReturnType<typeof createPostgresTeamStore> = createPostgresTeamStore(
    databaseUrl,
    featureFlags,
    scopeId("org", config.orgId),
  );
  const decisions = createPostgresDecisionStore(databaseUrl);
  const slackInstallation = createSlackInstallationStore(
    config.orgId,
    artifactMap("slack_installation"),
    connectorSecretKey,
    { ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}), secrets: secretStore },
  );
  const deploymentLayer = config.deploymentLayerDir
    ? loadDeploymentLayer(config.deploymentLayerDir)
    : emptyDeploymentLayer();
  const layerSkillsDir = config.deploymentLayerDir ? resolve(deploymentLayer.dir, "skills") : undefined;
  const brokeredTools = deploymentLayer.brokeredTools;
  const orgScope = scopeId("org", config.orgId);
  const auditLog = createPostgresAuditLog(databaseUrl, connectorSecretKey);
  const layerChanges = createPostgresNotifyBus<Record<string, never>>(
    databaseUrl,
    DEPLOYMENT_LAYER_CHANNEL,
    "deployment layer",
  );
  const deploymentLayerStore = createDeploymentLayerStore({
    backing: processMap<StoredDeploymentLayer>("deployment_layer"),
    runtime: deploymentLayer,
    fallbackSkills:
      config.seedSkills && layerSkillsDir
        ? readSeedSkills(layerSkillsDir, LAYER_CREATED_BY, LAYER_REVIEWER).map((skill) => skill.manifest)
        : [],
    builtinSkills: config.seedSkills
      ? [
          ...readSeedSkills(config.skillsSeedDir, "system:skills-seed", "system:skills-reviewer"),
          ...config.pluginSkillDirs
            .filter((dir) => resolve(dir) !== layerSkillsDir)
            .flatMap((dir) => readSeedSkills(dir, "system:plugin-skills", "system:plugin-skills-reviewer")),
        ]
      : [],
    published: () => layerChanges.emit({}),
    auditPersisted: (record) =>
      auditLog.recordOnce!(ambientTenant(), `deployment-layer:${orgScope}:${record.version}`, {
        at: record.updatedAt,
        principalId: record.updatedBy,
        action: "deployment_layer.updated",
        resource: record.contentHash,
        scopeLabel: orgScope,
      }),
  });
  const skills: SkillStore = createSkillStore({
    backing: artifactMap<Skill>("skills", ["scopeId"]),
    advisoryLock,
    catalog: { scopeId: orgScope, skills: () => deploymentLayerStore.skills() },
    ...(config.skillSigningSecret ? { signingSecret: config.skillSigningSecret } : {}),
  });
  let deploymentLayerLoad: Promise<unknown> | null = null;
  const deploymentLayerReady = (): Promise<unknown> => (deploymentLayerLoad ??= deploymentLayerStore.hydrate());
  const refreshDeploymentLayer = (): void =>
    void deploymentLayerStore
      .hydrate()
      .catch((error: unknown) => console.error("[deployment-layer] refresh failed:", errMessage(error)));
  let stopLayerWatch: (() => void) | null = null;
  const skillsReady = (): Promise<void> =>
    deploymentLayerReady().then(
      () => undefined,
      (e) => console.error("[seed] deployment layer not ready:", errMessage(e)),
    );
  const budgetOpts = {
    ...(config.budgetUsdPerWindow !== undefined ? { limitUsd: config.budgetUsdPerWindow } : {}),
    ...(config.orgBudgetUsdPerWindow !== undefined ? { orgLimitUsd: config.orgBudgetUsdPerWindow } : {}),
    windowMs: config.budgetWindowMs,
  };
  const budget =
    config.budgetUsdPerWindow !== undefined || config.orgBudgetUsdPerWindow !== undefined
      ? createPostgresBudgetTracker(databaseUrl, budgetOpts)
      : undefined;
  const resolution = createResolutionService(
    config.orgId,
    configStore,
    acl,
    config.securityScreen === "off" && overrides.securityScreener ? "enforce" : config.securityScreen,
  );

  const s3 = config.s3Endpoint ? s3Client(config.s3Region, { endpoint: config.s3Endpoint }) : undefined;
  const s3Override = s3 ? { _client: s3 } : {};
  const blobTransfer: BlobTransferStore =
    config.transferStore === "s3" && config.s3Bucket
      ? createS3BlobTransferStore({
          ...s3Override,
          bucket: config.s3Bucket,
          ...(config.s3Region ? { region: config.s3Region } : {}),
          ...(config.s3Prefix ? { prefix: config.s3Prefix } : {}),
        })
      : createLocalBlobTransferStore(join(config.dataDir, "transfer"));
  const byteBucket = config.snapshotStore === "s3" ? config.s3Bucket : undefined;
  const durableBytes = (s3Prefix: string, localDir: string): DurableByteStore =>
    byteBucket
      ? createS3DurableByteStore({
          ...s3Override,
          bucket: byteBucket,
          ...(config.s3Region ? { region: config.s3Region } : {}),
          prefix: `${config.s3Prefix ?? ""}${s3Prefix}`,
        })
      : createLocalDurableByteStore(join(config.dataDir, localDir));
  const files: FileArtifactStore = createPostgresFileArtifactStore(databaseUrl, durableBytes("", "docstore"));
  const fileUploads = byteBucket
    ? createDirectFileUploads({
        ...(s3 ? { client: s3, presign: (command, expiresIn) => getSignedUrl(s3, command, { expiresIn }) } : {}),
        bucket: byteBucket,
        ...(config.s3Region ? { region: config.s3Region } : {}),
        ...(config.s3Prefix ? { prefix: config.s3Prefix } : {}),
        store: createPostgresFileUploadStore(databaseUrl),
        files,
      })
    : undefined;
  const notebookMemory: MemoryService = createPostgresMemoryService(databaseUrl);
  const semanticMemory = createSemanticMemory({
    notebook: notebookMemory,
    databaseUrl,
    embeddingModel: () => configStore.getEmbeddingModelDurable(),
    resolveEmbedder: (id) => resolveMemoryEmbedder(id),
    leaderLease,
    createSweeper,
  });
  const memorySessions: { store?: SessionStore } = {};
  const memoryRegistryKey = deriveConnectorKey(connectorSecretKey, "memory-registry");
  const memoryRegistry = createMemoryRegistryStore({
    map: artifactMap<MemoryRegistry>(MEMORY_REGISTRY_TABLE),
    key: memoryRegistryKey,
    secrets: secretStore(memoryRegistryKey),
    ...(config.memoryProviderConfig ? { overlay: config.memoryProviderConfig } : {}),
  });
  const baseMemory: MemoryService = withMemoryTidy(
    createRegistryMemoryService({
      defaultMemory: semanticMemory.memory,
      ...(config.memoryProviderConfig ? { overlay: config.memoryProviderConfig } : {}),
      registry: memoryRegistry,
      ...(overrides.memoryRegistryFetch ? { registryFetch: overrides.memoryRegistryFetch } : {}),
      sessionItems: (sessionId) => {
        if (!memorySessions.store) throw new Error("session store is not ready");
        return memorySessions.store.getItems(sessionId, { limit: MEMORY_CAPTURE_ENTRY_WINDOW });
      },
    }),
    (scope) => memoryTidy.ensure(scope),
  );
  const mcpServers = createMcpServerStore(
    artifactMap<StoredMcpServer>("mcp_servers"),
    deriveConnectorKey(connectorSecretKey, "mcp-servers"),
  );
  const errors = withErrorReporting(createPostgresErrorLog(databaseUrl));
  const recordAmbientError = (event: Omit<ErrorEvent, "ts">, error?: unknown): void =>
    recordErrorInBinding(errors, event, error);
  const sandboxOnError = (
    e: { category: string; code: string; message: string; scopeLabel?: string },
    error?: unknown,
  ) =>
    recordAmbientError(
      {
        category: e.category,
        code: e.code,
        message: e.message,
        scopeLabel: (e.scopeLabel ?? "unknown") as ScopeId,
      },
      error,
    );
  const snapshotEgress = async (scope: string) => {
    const owner = await sandboxResources.ownerOf(scope);
    await configStore.refreshSecurity([orgScope, owner]);
    const policy = narrowEgressPolicies(
      configStore.getEgress(orgScope) ?? { denyAll: true, allowedHosts: [] },
      configStore.getEgress(owner),
    );
    return { owner, policy };
  };
  const sandboxCommon = {
    imageFor: (scope: string, sandboxId?: string): Promise<string | undefined> =>
      sandboxResources.imageFor(scope, sandboxId),
    advisoryLock,
    blobTransfer,
    extraTools: deploymentLayer.advertisedTools,
    credentialPaths: deploymentLayer.credentialPaths,
    connectorSdk: loadConnectorSdk,
    layerToolFiles: () => deploymentLayer.installFiles,
    ...controlPlaneOpts(config),
    onError: sandboxOnError,
  };
  const buildLocal = (): Sandbox => createLocalSandbox({ ...sandboxCommon, ...config.localSandbox });
  const buildSprites = (): Sandbox => {
    const { snapshotS3Bucket, ...sprites } = config.spritesSandbox;
    return createSpritesSandbox({
      snapshotEgress,
      ...sandboxCommon,
      ...sprites,
      initializationStore: artifactMap<StoredSprite>("sprites_initialization"),
      ...(snapshotS3Bucket
        ? { snapshots: createS3SnapshotStore({ bucket: snapshotS3Bucket, prefix: "sprites-home" }) }
        : {}),
    });
  };
  const smolmachinesBodies = artifactMap<StoredSmolmachinesSandbox>("smolmachines_sandbox_bodies");
  const buildSmolmachines = (): Sandbox => {
    const { snapshotS3Bucket, snapshotIntervalSec, ...smol } = config.smolmachinesSandbox;
    return createSmolmachinesSandbox({
      snapshotEgress,
      ...sandboxCommon,
      ...smol,
      ...(snapshotIntervalSec !== undefined ? { snapshotIntervalMs: snapshotIntervalSec * 1000 } : {}),
      store: smolmachinesBodies,
      ...(snapshotS3Bucket
        ? { snapshots: createS3SnapshotStore({ bucket: snapshotS3Bucket, prefix: "smolmachines-home" }) }
        : {}),
    });
  };
  const e2bBodies = artifactMap<StoredE2bSandbox>("e2b_sandbox_bodies");
  const modalBodies = artifactMap<StoredModalSandbox>("modal_sandbox_bodies");
  const awsBodies = artifactMap<StoredMicrovm>("aws_sandbox_bodies");
  const renderBodies = artifactMap<StoredRenderSandbox>("render_sandbox_bodies");
  const renderScratch = artifactMap<StoredRenderScratch>("render_scratch_bodies");
  const renderCleanup = artifactMap<StoredRenderCleanup>("render_sandbox_cleanup");
  const renderClient =
    config.renderSandbox.apiKey && config.renderSandbox.workspaceId && config.renderSandbox.image
      ? createSdkRenderClient({
          apiKey: config.renderSandbox.apiKey,
          workspaceId: config.renderSandbox.workspaceId,
          ...(config.renderSandbox.sandboxGroupId ? { sandboxGroupId: config.renderSandbox.sandboxGroupId } : {}),
        })
      : undefined;
  const renderBaseStore = processMap<StoredRenderBase>("render_sandbox_bases");
  const renderImages = [
    config.renderSandbox.image,
    ...Object.values(config.sandboxImages).map((refs) => refs.render),
  ].filter((ref): ref is string => !!ref);
  const renderBaseFor = (client: NonNullable<typeof renderClient>, image: string, chosenImage?: string) =>
    createRenderBase({
      client,
      store: renderBaseStore,
      image,
      ...(chosenImage ? { chosenImage } : {}),
      ...(config.renderSandbox.sandboxGroupId ? { sandboxGroupId: config.renderSandbox.sandboxGroupId } : {}),
      keepImages: renderImages,
      hold: (work) =>
        leaderLease.hold(`render:sandbox-base:${config.renderSandbox.sandboxGroupId ?? "default"}:${image}`, work),
      onError: sandboxOnError,
    });
  const renderBase =
    renderClient && config.renderSandbox.image ? renderBaseFor(renderClient, config.renderSandbox.image) : undefined;
  const renderChosenBases = new Map(
    Object.entries(config.sandboxImages).flatMap(([name, refs]) =>
      renderClient && refs.render ? [[refs.render, renderBaseFor(renderClient, refs.render, name)] as const] : [],
    ),
  );
  let renderBasePreparing: AbortController | undefined;
  const e2bClient = (use: "computers" | "apps"): E2bClient => {
    const e2b = config.e2bSandbox;
    if (!e2b.apiKey)
      throw new Error(`${use === "apps" ? "DEPLOY_PROVIDER" : "SANDBOX_BACKEND"}=e2b requires E2B_API_KEY`);
    const ttlSec = use === "apps" ? E2B_DEPLOY_IDLE_TIMEOUT_SEC : e2b.sandboxTtlSec;
    return createSdkE2bClient({
      apiKey: e2b.apiKey,
      ...(e2b.templateId ? { templateId: e2b.templateId } : {}),
      ...(ttlSec ? { sandboxTtlMs: ttlSec * 1000 } : {}),
      ...(e2b.maxLifetimeSec ? { maxLifetimeMs: e2b.maxLifetimeSec * 1000 } : {}),
      ...(e2b.proxy ? { proxy: e2b.proxy } : {}),
      ...(use === "computers" && e2b.egressProxyUrl ? { egressProxyUrl: e2b.egressProxyUrl } : {}),
    });
  };
  const buildE2b = (): Sandbox => {
    const e2b = config.e2bSandbox;
    return createE2bSandbox({
      snapshotEgress,
      ...sandboxCommon,
      client: e2bClient("computers"),
      ...(e2b.namePrefix ? { namePrefix: e2b.namePrefix } : {}),
      ...(e2b.defaultTimeoutSec ? { defaultTimeoutSec: e2b.defaultTimeoutSec } : {}),
      keepWarmSec: Math.ceil(config.backgroundJobTtlMaxMs / 1000),
      ...(e2b.snapshotIntervalSec !== undefined ? { snapshotIntervalMs: e2b.snapshotIntervalSec * 1000 } : {}),
      ...(e2b.nativeSnapshotIntervalSec !== undefined
        ? { nativeSnapshotIntervalMs: e2b.nativeSnapshotIntervalSec * 1000 }
        : {}),
      ...(e2b.egressProxyUrl ? { egressProxyUrl: e2b.egressProxyUrl } : {}),
      extraTools: [...(e2b.templateId ? E2B_TEMPLATE_TOOLS : []), ...deploymentLayer.advertisedTools],
      store: e2bBodies,
      ...(e2b.snapshotS3Bucket
        ? { snapshots: createS3SnapshotStore({ bucket: e2b.snapshotS3Bucket, prefix: "e2b-home" }) }
        : {}),
    });
  };
  const managedAgentsBodies = artifactMap<StoredManagedAgentsSandbox>("do_managed_agents_sandbox_bodies");
  const buildManagedAgents = (): Sandbox => {
    const managedAgents = config.managedAgentsSandbox;
    if (!managedAgents.apiToken) throw new Error("SANDBOX_BACKEND=do-managed-agents requires DO_AGENTS_API_TOKEN");
    return createManagedAgentsSandbox({
      snapshotEgress,
      ...sandboxCommon,
      client: createSdkManagedAgentsClient({
        apiToken: managedAgents.apiToken,
        ...(managedAgents.apiBaseUrl ? { apiBaseUrl: managedAgents.apiBaseUrl } : {}),
        ...(managedAgents.template ? { template: managedAgents.template } : {}),
        ...(managedAgents.sizeSlug ? { sizeSlug: managedAgents.sizeSlug } : {}),
        ...(managedAgents.idleTimeoutSec ? { idleTimeoutSec: managedAgents.idleTimeoutSec } : {}),
      }),
      ...(managedAgents.namePrefix ? { namePrefix: managedAgents.namePrefix } : {}),
      ...(managedAgents.defaultTimeoutSec ? { defaultTimeoutSec: managedAgents.defaultTimeoutSec } : {}),
      ...(managedAgents.snapshotIntervalSec !== undefined
        ? { snapshotIntervalMs: managedAgents.snapshotIntervalSec * 1000 }
        : {}),
      ...(managedAgents.egressProxyUrl ? { egressProxyUrl: managedAgents.egressProxyUrl } : {}),
      extraTools: [...(managedAgents.template ? QM_TEMPLATE_TOOLS : []), ...deploymentLayer.advertisedTools],
      store: managedAgentsBodies,
      ...(managedAgents.snapshotS3Bucket
        ? {
            snapshots: createS3SnapshotStore({ bucket: managedAgents.snapshotS3Bucket, prefix: "managed-agents-home" }),
          }
        : {}),
    });
  };
  const buildModal = (): Sandbox => {
    const modal = config.modalSandbox;
    const { tokenId, tokenSecret } = modal;
    if (!tokenId || !tokenSecret)
      throw new Error("SANDBOX_BACKEND=modal requires MODAL_TOKEN_ID and MODAL_TOKEN_SECRET");
    return createModalSandbox({
      snapshotEgress,
      ...sandboxCommon,
      client: tenantModalClient(
        { appName: modal.appName ?? "qm", ...(modal.environment ? { environment: modal.environment } : {}) },
        (shape) =>
          createSdkModalClient({
            tokenId,
            tokenSecret,
            appName: shape.appName,
            ...(modal.image ? { image: modal.image } : {}),
            ...(shape.environment ? { environment: shape.environment } : {}),
            ...(modal.cpus !== undefined ? { cpus: modal.cpus } : {}),
            ...(modal.regions?.length ? { regions: modal.regions } : {}),
            ...(modal.sandboxTimeoutSec ? { sandboxTimeoutMs: modal.sandboxTimeoutSec * 1000 } : {}),
            ...(modal.reapIdleSec ? { idleTimeoutMs: 2 * modal.reapIdleSec * 1000 } : {}),
            ...(modal.snapshotRetentionSec !== undefined
              ? { snapshotRetentionMs: modal.snapshotRetentionSec * 1000 }
              : {}),
            ...(modal.egressProxyUrl ? { egressProxyUrl: modal.egressProxyUrl } : {}),
          }),
      ),
      ...(modal.namePrefix ? { namePrefix: modal.namePrefix } : {}),
      ...(modal.defaultTimeoutSec ? { defaultTimeoutSec: modal.defaultTimeoutSec } : {}),
      ...(modal.nativeSnapshotIntervalSec !== undefined
        ? { nativeSnapshotIntervalMs: modal.nativeSnapshotIntervalSec * 1000 }
        : {}),
      ...(modal.rotateAfterSec ? { rotateAfterMs: modal.rotateAfterSec * 1000 } : {}),
      ...(modal.reapIdleSec ? { reapIdleMs: modal.reapIdleSec * 1000 } : {}),
      ...(modal.egressProxyUrl ? { egressProxyUrl: modal.egressProxyUrl } : {}),
      store: modalBodies,
      ...(modal.snapshotS3Bucket
        ? { snapshots: createS3SnapshotStore({ bucket: modal.snapshotS3Bucket, prefix: "modal-home" }) }
        : {}),
    });
  };
  const buildAgent37 = (): Sandbox => createAgent37Sandbox({ ...sandboxCommon, ...config.agent37Sandbox });
  const superserveBodies = artifactMap<StoredSuperserveSandbox>("superserve_sandbox_bodies");
  const superserveEpochs = processMap<StoredConfigEpoch>("superserve_config_epochs");
  const buildSuperserve = (): Sandbox => {
    const ss = config.superserveSandbox;
    if (!ss.apiKey && config.sandboxBackend === "superserve")
      throw new Error("SANDBOX_BACKEND=superserve requires SUPERSERVE_API_KEY");
    if (!ss.template)
      throw new Error("SANDBOX_BACKEND=superserve requires SUPERSERVE_TEMPLATE (a ready qm-agent-<release> template)");
    const keepWarmSec = Math.ceil(config.backgroundJobTtlMaxMs / 1000);
    const generationKey = superserveGenerationKey(ss, config.buildSha, keepWarmSec);
    const configEpoch = ss.configGeneration ?? createConfigEpochResolver(superserveEpochs, generationKey, advisoryLock);
    const base = {
      ...(ss.apiKey ? { apiKey: ss.apiKey } : {}),
      namePrefix: ss.namePrefix ?? "qm",
      template: ss.template,
    };
    return tenantSuperserveSandbox(base, ({ apiKey, namePrefix, template = ss.template }) =>
      createSuperserveSandbox({
        ...sandboxCommon,
        configEpoch,
        client: createSdkSuperserveClient({ apiKey, ...(ss.baseUrl ? { baseUrl: ss.baseUrl } : {}), template }),
        namePrefix,
        template,
        ...(ss.homeDir ? { homeDir: ss.homeDir } : {}),
        ...(ss.idlePauseSec !== undefined ? { idlePauseSec: ss.idlePauseSec } : {}),
        keepWarmSec,
        ...(ss.retentionSec !== undefined ? { retentionSec: ss.retentionSec } : {}),
        ...(ss.egressAllow ? { egressAllow: ss.egressAllow } : {}),
        ...(ss.egressDeny ? { egressDeny: ss.egressDeny } : {}),
        ...(ss.defaultTimeoutSec ? { defaultTimeoutSec: ss.defaultTimeoutSec } : {}),
        store: superserveBodies,
      }),
    );
  };
  const buildAws = (): Sandbox => {
    if (!config.awsSandbox.s3Bucket) throw new Error("SANDBOX_BACKEND=aws requires AWS_SANDBOX_S3_BUCKET");
    if (config.awsSandbox.egressProxyUrl && !config.awsSandbox.egressConnectorArns?.length)
      throw new Error(
        "EGRESS_PROXY_URL applies to the aws sandbox backend but AWS_SANDBOX_EGRESS_CONNECTORS is unset, so MicroVMs would get open internet egress that bypasses the proxy. Set AWS_SANDBOX_EGRESS_CONNECTORS to an egress connector that only reaches the proxy, or list aws in EGRESS_PROXY_EXEMPT_BACKENDS.",
      );
    return createAwsSandbox({
      snapshotEgress,
      ...sandboxCommon,
      ...config.awsSandbox,
      s3Bucket: config.awsSandbox.s3Bucket,
      store: awsBodies,
    });
  };
  const buildPorter = (): Sandbox => createPorterSandbox({ ...sandboxCommon, ...config.porterSandbox });
  const buildRender = (): Sandbox => {
    const render = config.renderSandbox;
    if (!renderClient || !renderBase) {
      throw new Error("SANDBOX_BACKEND=render requires RENDER_API_KEY, RENDER_WORKSPACE_ID, and RENDER_SANDBOX_IMAGE");
    }
    return createRenderSandbox({
      ...sandboxCommon,
      client: renderClient,
      base: renderBase,
      chosenBases: renderChosenBases,
      ...(render.defaultTimeoutSec !== undefined ? { defaultTimeoutSec: render.defaultTimeoutSec } : {}),
      ...(render.egressProxyUrl ? { egressProxyUrl: render.egressProxyUrl } : {}),
      store: renderBodies,
      scratchStore: renderScratch,
      cleanupStore: renderCleanup,
      namespaceStore: artifactMap<StoredRenderNamespace>("render_sandbox_namespace"),
    });
  };
  const buildBackend: Record<Config["sandboxBackend"], () => Sandbox> = {
    local: buildLocal,
    sprites: buildSprites,
    smolmachines: buildSmolmachines,
    e2b: buildE2b,
    modal: buildModal,
    aws: buildAws,
    porter: buildPorter,
    agent37: buildAgent37,
    render: buildRender,
    superserve: buildSuperserve,
    "do-managed-agents": buildManagedAgents,
  };
  const enabledBackends = new Set(enabledSandboxBackends(config));
  const sandboxBackends: SandboxBackends = {
    [config.sandboxBackend]: buildBackend[config.sandboxBackend](),
  };
  for (const name of Object.keys(buildBackend) as Array<Config["sandboxBackend"]>) {
    if (name !== config.sandboxBackend && enabledBackends.has(name)) sandboxBackends[name] = buildBackend[name]();
  }
  Object.assign(
    sandboxBackends,
    buildSandboxProviders({
      env: config.sandboxProviderEnv,
      defaultTimeoutSec: Math.ceil(config.execTimeoutDefaultMs / 1000),
      credentialPaths: deploymentLayer.credentialPaths,
      advertisedTools: deploymentLayer.advertisedTools,
      installFiles: () => deploymentLayer.installFiles,
      blobStaging: { blobTransfer, ...controlPlaneOpts(config) },
      creatorOf: (scope) => sandboxResources.creatorOf(scope),
      createdBy: (scope) => sandboxResources.createdBy(scope),
      onError: sandboxOnError,
    }),
  );
  const sandboxRecords = artifactMap<SandboxResource>("sandbox_resources");
  const sandboxDefaults = artifactMap<SandboxDefault>("sandbox_defaults");
  const sandboxResources = createSandboxResources({
    records: sandboxRecords,
    images: config.sandboxImages,
    closedBackends: config.closedSandboxBackends,
    loads: artifactMap<LoadSample>("sandbox_loads"),
    defaults: sandboxDefaults,
    upgrade: async () => {
      const choice = await tenantSandboxChoice({
        backend: config.sandboxBackend,
        scopeBackends: config.legacySandboxScopeDefaults ?? {},
      });
      await upgradeLegacySandboxes({
        availableBackends: Object.keys(sandboxBackends),
        records: sandboxRecords,
        defaults: sandboxDefaults,
        marker: artifactMap<{ activatedAt: string }>("sandbox_resource_rollout"),
        routes: () => artifactMap<LegacyRoute>("sandbox_routing").entries(),
        lock: advisoryLock,
        legacyBackend: (scope) => legacySandboxBackendForScope(scope, choice.backend, choice.scopeBackends),
        specFor: (backend) => sandboxBackends[backend]?.profile.spec,
        legacyScopes: async () => [
          ...(await sessions.distinctScopes()).map((scope) => scope.scopeId),
          ...(await environments.list()).map((environment) => environment.id),
        ],
        legacySandboxes: async () => {
          const [e2b, modal, aws, superserve] = await Promise.all([
            e2bBodies.entries(),
            modalBodies.entries(),
            awsBodies.entries(),
            superserveBodies.entries(),
          ]);
          return [
            ...e2b.map(([scopeId]) => ({ scopeId, backend: "e2b" as const })),
            ...modal.map(([scopeId]) => ({ scopeId, backend: "modal" as const })),
            ...aws.map(([scopeId]) => ({ scopeId, backend: "aws" as const })),
            ...superserve.map(([scopeId]) => ({ scopeId, backend: "superserve" as const })),
          ];
        },
      });
    },
    backends: sandboxBackends,
    defaultBackend: config.sandboxBackend,
    lock: advisoryLock,
    beforeRetire: async (record) => {
      if ((await processes?.listLive())?.some((process) => process.sandboxId === record.id))
        throw new Error("stop this sandbox's background jobs before retiring it");
      if ((await harnessStore.entries()).some(([, session]) => session.enabled && session.sandboxId === record.id))
        throw new Error("stop the Claude Code session running on this sandbox before retiring it");
      await sessionArchives
        ?.beforeRetire(record)
        .catch((error) => reportFailure("session archive: before retire", error, record.id));
    },
    provisionOptions: async (scopeId) => {
      const secret = config.capabilitySecret ?? config.signingSecret;
      if (!secret) return {};
      const egressToken = await mintCapabilityToken(
        {
          actorId: "system:sandbox-create",
          scopeId,
          aud: EGRESS_PROXY_AUD,
          egress: egressClaimAllowingControlPlane({ allowedHosts: [] }, config.apiBaseUrl ?? "", true),
          exp: Date.now() + CAPABILITY_TTL_MS,
        },
        secret,
        config.capabilityTokenCompression,
      );
      return { egressToken };
    },
    canUseScope: (actorId, scopeId) => membership.canUseSandboxScope!(actorId, scopeId),
  });
  const sandbox: Sandbox = createSandboxRouter({
    resources: sandboxResources,
    backends: sandboxBackends,
    defaultBackend: config.sandboxBackend,
    onError: sandboxOnError,
  });
  const secretSource =
    config.secretsBackend === "aws"
      ? createLayeredSecretSource(
          createEnvSecretSource(),
          createAwsSecretsManagerSource({ prefix: config.secretsPrefix }),
        )
      : createEnvSecretSource();
  const resolveClient: OAuthClientResolver = withPublicOAuthClients(
    createConnectorClientResolver({
      reader: configStore,
      orgScopeId: (o) => scopeId("org", o),
      secrets: secretSource,
    }),
  );
  const legacyCredentialKey =
    config.signingSecret && config.signingSecret !== connectorSecretKey
      ? deriveConnectorKey(config.signingSecret, "keychain")
      : undefined;
  const credentialKey: SecretKey = {
    ...deriveConnectorKey(connectorSecretKey, "keychain"),
    ...(legacyCredentialKey ? { fallbacks: [legacyCredentialKey] } : {}),
  };
  const keychain: Keychain = createKeychain({
    creds: artifactMap<KeychainCredential>("keychain_credentials", ["ownerId"]),
    grants: artifactMap<KeychainGrant>("keychain_grants", ["ownerId"]),
    asks: artifactMap<KeychainAsk>("keychain_asks"),
    key: credentialKey,
    secrets: secretStore,
    lock: advisoryLock,
    refreshConnector: (() => {
      const base = makeRefresh({ resolveClient });
      const subscriptions = new Map([
        ["auth.openai.com", refreshChatGPTTokens],
        ["claude.ai", refreshClaudeTokens],
      ]);
      return async (host: string, token: OAuthToken, ctx?: { accountType?: string; clientRef?: string }) => {
        const subscription = subscriptions.get(host);
        if (!subscription || !token.refreshToken) return base(host, token, ctx);
        return oauthTokenFromUserTokens(await subscription(token.refreshToken));
      };
    })(),
  });
  const oauthTokenFromUserTokens = (fresh: {
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
    accountId?: string;
    expiresAt?: number;
  }): OAuthToken => ({
    accessToken: fresh.accessToken,
    ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}),
    ...(fresh.idToken ? { idToken: fresh.idToken } : {}),
    ...(fresh.accountId ? { accountId: fresh.accountId } : {}),
    ...(fresh.expiresAt !== undefined ? { expiresAt: fresh.expiresAt } : {}),
  });
  const userModelCredentials = createUserModelCredentialStore({ keychain });
  const serviceCreds = withDeploymentCredentials(
    keychain,
    scopeId("org", config.orgId),
    config.brokerCredentials ?? [],
  );
  const genericChat = config.genericChat;
  const mcpToolService = createMcpToolService({
    servers: mcpServers,
    audit: auditLog,
    ...(genericChat
      ? {
          organizationBearer: async () => {
            const org = await sessions.tenantLookup.boundExternalOrg(ambientTenant(), genericChat.issuer);
            return org && genericChatOrganizationBearer(genericChat.secret, org);
          },
        }
      : {}),
    userTokens: keychain,
    ...(config.publicWebUrl
      ? {
          signInUrl: (id: string) => `${config.publicWebUrl!.replace(/\/$/, "")}${keychainRowPath(id)}`,
        }
      : {}),
  });
  const browserSessionStore: BrowserSessionStore = createBrowserSessionStore({
    sessions: artifactMap<StoredBrowserSession>("browser_sessions"),
    key: credentialKey,
    secrets: secretStore,
  });
  const connectorTokens = withOperatorTokenFallback(keychain, config.egressServiceHosts ?? [], secretSource);
  const consentLinks: ConsentLinkStore = createConsentLinkStore(artifactMap<ConsentLinkRecord>("consent_links"));
  const oauthFlows: OAuthFlowStore = createOAuthFlowStore(artifactMap<OAuthState>("oauth_flows"));
  const secretDrops: SecretDropStore = createSecretDropStore(artifactMap("secret_drops"));
  const autoPilotReviews = artifactMap<ReviewRecord>("auto_pilot_reviews");

  const sessions: SessionStore = withMentionNotices(createPostgresSessionStore(databaseUrl), (notices) =>
    sendNotices(notices),
  );
  memorySessions.store = sessions;
  const toolOutput = createPostgresToolOutputStore({
    pool: pgArtifactMap.pool,
    bytesFor: (prefix) => durableBytes(prefix, prefix),
  });
  const runSignals: RunSignalStore = createPostgresRunSignalStore(databaseUrl);
  const writeModelRegistry = <T>(fn: () => Promise<T>): Promise<T> =>
    advisoryLock.withLock("model-registry", async () => {
      await refreshModels();
      return fn();
    });
  const customProviders = createCustomProviderStore({
    write: writeModelRegistry,
    backing: artifactMap("custom_model_providers"),
    keyMaterial: connectorSecretKey,
    secrets: secretStore,
  });
  const modelVerifier = createModelVerifier({
    credentials: modelCredentials,
    keyMaterial: connectorSecretKey,
    modelGateway: gatewayTransport,
    probe: overrides.modelVerificationProbe,
    fetchImpl: overrides.modelCredentialFetch,
  });
  const modelRegistry = createModelOverlayStore(artifactMap("model_registry"), writeModelRegistry, modelVerifier);
  const refreshCustomProviders = async () => {
    setCustomProviders(await customProviders.enabled());
  };
  const reported =
    (context: string) =>
    (e: unknown): never => {
      reportFailure(context, e);
      throw e;
    };
  const stopTenantLoad = onTenantLoad(() =>
    Promise.all([
      configStore.hydrate?.().catch(reported("tenant load: hydrate configuration")),
      refreshModels().catch(reported("tenant load: hydrate models")),
      identity.refresh().catch(reported("tenant load: hydrate identity")),
    ]),
  );
  const stopSettingsLoad = onTenantLoad(
    () => loadTenantSettings(pgArtifactMap.pool).catch(reported("tenant load: hydrate tenant settings")),
    TENANT_SETTINGS_REFRESH_MS,
  );
  const refreshModels = async () => {
    await gatewayCatalog?.refresh();
    await refreshCustomProviders();
    await modelRegistry.refresh();
  };
  const resolveMemoryEmbedder = async (id: string): Promise<MemoryEmbedder> => {
    const model = resolveEmbeddingModel(id);
    if (!model) throw new Error(`Embedding model unavailable: ${id}`);
    const key = model.provider === "openai" ? await modelCredentials.resolve("openai") : null;
    return createMemoryEmbedder(model, key, gatewayTransport, overrides.modelCredentialFetch);
  };
  const resolveModelProviderKeys = async () => {
    await refreshModels();
    const [anthropic, openai, openrouter, enabledCustom] = await Promise.all([
      modelCredentials.resolve("anthropic"),
      modelCredentials.resolve("openai"),
      modelCredentials.resolve("openrouter"),
      customProviders.enabled(),
    ]);
    const customKeys = Object.fromEntries(
      (
        await Promise.all(
          enabledCustom.map(async (p) => {
            try {
              return [p.id, (await customProviders.resolveKey(p.id)) ?? KEYLESS_ENDPOINT] as const;
            } catch (e) {
              reportFailure("model: custom provider key unreadable", e, p.id);
              return [p.id, null] as const;
            }
          }),
        )
      ).filter(([, key]) => key),
    );
    return {
      ...(anthropic ? { anthropic } : {}),
      ...(openai ? { openai } : {}),
      ...(openrouter ? { openrouter } : {}),
      ...customKeys,
    };
  };
  let companyChatGPTAuth: CompanyChatGPTAuth | undefined;
  if (config.codexAuthCredential)
    companyChatGPTAuth = keychainCompanyChatGPTAuth({ keychain, credentialId: config.codexAuthCredential });
  const resolveCompanySubscriptionKeys = async (): Promise<ProviderKeys> => {
    if (!companyChatGPTAuth) return {};
    try {
      const token = await companyChatGPTAuth.accessToken();
      return token ? { [CODEX_SUBSCRIPTION_PROVIDER]: token } : {};
    } catch (e) {
      reportFailure("model: company ChatGPT auth unreadable", e, companyChatGPTAuth.description);
      return {};
    }
  };
  const companyClaudeAuthEnv = config.claudeAuthCredential
    ? keychainEnvCredential(keychain, config.claudeAuthCredential, ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"])
    : undefined;
  const resolveCompanyClaudeKeys = async (): Promise<ProviderKeys> => {
    if (!companyClaudeAuthEnv) return {};
    const env = await companyClaudeAuthEnv();
    const token = env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN;
    if (!token)
      console.error(
        `[model] company Claude subscription credential ${config.claudeAuthCredential} yielded no token (missing, expired, or not an env credential)`,
      );
    return token ? { anthropic: token } : {};
  };
  const resolveCompanyProviderKeys = async (): Promise<ProviderKeys> => {
    const [claude, metered, chatgpt] = await Promise.all([
      resolveCompanyClaudeKeys(),
      resolveModelProviderKeys(),
      resolveCompanySubscriptionKeys(),
    ]);
    return { ...claude, ...metered, ...chatgpt };
  };
  const runtimeOrgScope = scopeId("org", config.orgId);
  const orgBaseModelId = (): string | undefined =>
    configStore.getRuntimeSelection(runtimeOrgScope)?.modelId ?? configStore.getBaseModel(runtimeOrgScope) ?? undefined;
  const deploymentDefaultModel = () =>
    defaultModel(
      configuredModel(config),
      baseModelProviders(config) ??
        (gatewayTransport
          ? { ...directProviderAvailability, modelIds: new Set(Object.keys(gatewayTransport.models)) }
          : undefined),
    );
  const configDefault = configRouteOptions(config).defaultModelId;
  const modelRoutes = createModelRoutes({
    resolveBaseModelId: () => orgBaseModelId() ?? deploymentDefaultModel(),
    ...(configDefault ? { defaultModelId: configDefault } : {}),
    resolveProviderKeys: resolveCompanyProviderKeys,
    ownProviders: ownModelProviders,
    personalKeysFor: async (actorId, account) => {
      const chosen = account ?? (await configStore.getModelAccountDurable(actorId));
      if (chosen === "company") return undefined;
      const personal = await loadPersonalModelAuth(userModelCredentials, actorId, chosen, undefined);
      if (!personal) throw new Error(`${actorId} chose the ${chosen} AI account but has no usable credential for it`);
      return personal.keys;
    },
    ...(gatewayTransport ? { modelGateway: gatewayTransport } : {}),
    companyModelId: (id: string) => companyModelId(id, directProviderAvailability),
    resolveFallbackRuntime: () => configStore.getPurposeRuntime("fallback"),
  });
  const autoPilot = {
    store: autoPilotReviews,
    credentialHost: (handle: string, actorId: string) =>
      gitCredentialHost(handle, actorId, { serviceCreds, keychain }, scopeId("org", config.orgId)),
    ...(config.apiBaseUrl ? { gitProxy: `${trimTrailingSlashes(config.apiBaseUrl)}${GIT_HTTP_BROKER_PREFIX}` } : {}),
    ask: Object.assign(
      async (system: string, prompt: string, signal?: AbortSignal) => {
        const route = await modelRoutes.route(modelRoutes.baseModelId());
        assertReviewFits(system, prompt, route.model.contextWindow);
        const answer = await oneShot("auto-pilot-review", route.model, route.keys, system, prompt, {
          ...(route.gateway ? { modelGateway: route.gateway } : {}),
          purpose: "judge",
          ...(signal ? { signal } : {}),
        });
        return answer === undefined ? undefined : { answer, model: route.modelId };
      },
      { room: async () => reviewRoom((await modelRoutes.route(modelRoutes.baseModelId())).model.contextWindow) },
    ),
  };
  const backendsThat = (can: (profile: Sandbox["profile"]) => boolean | undefined): string[] =>
    Object.entries(sandboxBackends)
      .filter(([, backend]) => backend && can(backend.profile))
      .map(([name]) => name);
  const baseAgent =
    overrides.agent ??
    createAgent({
      ...agentConfigOptions(config),
      memorySizedBackends: backendsThat((profile) => profile.sizesMemory),
      sandboxImages: [...new Set(sandboxResources.profiles().flatMap((profile) => profile.images ?? []))],
      imageRestartBackends: backendsThat((profile) => profile.changesImageOnRestart),
      routes: modelRoutes,
      signals: runSignals,
    });
  const fallback = {
    get modelId() {
      return deploymentDefaultModel();
    },
  };
  const decisionBackend =
    overrides.decisionBackend ??
    createDecisionBackend({
      providers: (tenant, ids) => decisions.providers(tenant, ids),
      builtIn: [STEER_GATEWAY_PROVIDER],
      ...(modelRoutes.gateway ? { gateway: modelRoutes.gateway } : {}),
      credential: async (slug) => {
        const rec = nonDeploymentCredential(
          await serviceCreds.getServiceCredentialSecret(scopeId("org", config.orgId), slug),
        );
        return rec ? { host: rec.host, enabled: rec.enabled, headers: credentialRequestHeaders(rec) } : null;
      },
    });
  const decide = createDecisionHooks(decisions, decisionBackend, auditLog, (tenant, actorId, scope) =>
    personas.summaries(tenant, actorId, scope),
  );
  const utilityModelId = (): string => modelRoutes.utilityModelId();
  const hydrateModelCatalog = async (): Promise<unknown> => {
    await refreshModels();
    if (!(await modelCredentials.availability()).openrouter) return undefined;
    return selectableModelCatalog(overrides.modelCredentialFetch);
  };
  const resolveRequestedRuntime = (route: SessionRoute, requested: SessionRoute["runtime"]) =>
    resolveRuntimeChoice(
      configStore,
      runtimeOrgScope,
      route.scopeLabel ?? runtimeOrgScope,
      fallback,
      requested,
      hydrateModelCatalog,
      route.runtimePurpose,
      route.session,
    );
  const resolveSessionRuntime = async (route: SessionRoute): Promise<RuntimeChoice> => {
    if (!route.runtimePinned || !route.runtime?.modelId) return resolveRequestedRuntime(route, route.runtime);
    if (!modelSupported(route.runtime.modelId)) throw new Error(`Unsupported model: ${route.runtime.modelId}`);
    return { ...route.runtime, modelId: route.runtime.modelId };
  };
  const agent = withResolvedRuntime(
    baseAgent,
    async (input, routedBy) => {
      const routed = await routeTurnRuntime(
        (await input.turnStart?.())?.find((r) => r.runtime),
        (requested) => resolveRequestedRuntime(input, requested),
        () => resolveSessionRuntime(input),
      );
      if (routed.routedBy) routedBy(routed.routedBy);
      return routed.choice;
    },
    resolveSessionRuntime,
    (route) => modelRoutes.session(route),
  );

  if (config.securityScreen === "off" || config.securityScreenClassifier !== "model") {
    delete agent.screenSecurity;
  }

  const leaseTtlMs = config.leaseTtlMs;
  const maxAttempts = config.maxAttempts;
  const runStore = createPostgresRunStore(databaseUrl, { maxClaims: config.maxClaims });
  const blockingApprovalSessions = async (sessionIds: readonly string[]): Promise<Set<string>> => {
    if (!sessionIds.length) return new Set();
    const wanted = new Set(sessionIds);
    return new Set(
      (await approvals.select({ where: { field: "sessionId", anyOfFold: sessionIds } }))
        .filter(
          (r) => wanted.has(r.sessionId) && r.blocksInput !== false && actorAssertionActive(identity, r.request?.actor),
        )
        .map((r) => r.sessionId),
    );
  };
  const workingAncestors = async (session: Session) => {
    const root = await stoppableRoot(sessions, session);
    const awaiting = await blockingApprovalSessions(root ? [root.id] : []);
    const ancestors = root && !awaiting.has(root.id) ? [root] : [];
    return Promise.all(
      ancestors.map(async (ancestor) => ({
        session: ancestor,
        participants: await sessions.participantsOf(ancestor.id),
      })),
    );
  };
  const announceQueued = async (input: EnqueueInput, result: EnqueueResult): Promise<void> => {
    if (result.deduped) return;
    try {
      const known = await sessions.getByThread(input.sessionId);
      const participants = known ? await sessions.participantsOf(known.id) : [];
      const ancestors = known?.parentSessionId ? await workingAncestors(known) : [];
      sessionStateBus.emit({
        threadRef: input.sessionId,
        ...(known ? { sessionId: known.id } : {}),
        state: "working",
        at: result.run.createdAt,
        participants: participants.length ? participants : [input.request.actor.id],
      });
      for (const ancestor of ancestors)
        sessionStateBus.emit({
          threadRef: ancestor.session.threadRef,
          sessionId: ancestor.session.id,
          state: "working",
          at: result.run.createdAt,
          participants: ancestor.participants,
        });
    } catch (error) {
      reportFailure("runs: announce working", error, `thread=${input.sessionId}`);
    }
  };
  const runs: RunStore = {
    ...runStore.runs,
    async enqueue(input, client) {
      const result = await runStore.runs.enqueue(input, client);
      if (!client) await announceQueued(input, result);
      return result;
    },
  };
  const processHost = supportsProcessSessions(sandbox)
    ? { sandbox, processes: createPostgresProcessRegistry(databaseUrl) }
    : undefined;
  const processes = processHost?.processes;
  const finishCredentials = (handle: SandboxHandle, processId: string) =>
    finishProcessCredentials({ sandbox, processes: processes!, keychain }, handle, processId);

  const swarms =
    config.swarmsEnabled !== false
      ? createSwarmService({
          defaults: config.swarmDefaults,
          store: createSwarmStore(artifactMap<SwarmStorage>("swarms", ["pending"]), {
            runs,
            sessions,
            pg: pgArtifactMap.pool,
          }),
          sessions,
          runs,
          sandboxes: sandboxResources,
          lock: advisoryLock,
          signals: runSignals,
          ...(processes ? { sweepProcesses: () => processReaper!.sweepNow() } : {}),
          authorize: async (rawClaims) => {
            const claims = await hydrateCapabilityMembers(rawClaims, runs);
            await identity.refresh();
            return (
              identity.isInternal(identity.classify(claims.actorId)) &&
              (claims.members ?? []).every((member) =>
                identity.isInternal(identity.classify(member.id, member.type === "guest")),
              ) &&
              app.authorizesCapabilityScope(claims)
            );
          },
        })
      : undefined;

  const appPageViews = config.awsDeploy.appsDomain ? createPostgresAppPageViewLog(databaseUrl) : undefined;
  const brokerSessions = createPostgresBrokerSessions(databaseUrl);
  const replayDedupe = createPostgresReplayDedupe(databaseUrl);
  const credentialUsage = createPostgresCredentialUsageSink(databaseUrl);
  const egressAudit = createPostgresEgressAuditSink(databaseUrl);
  const runStreamEvents = createPostgresNotifyBus<RunStreamEvent>(databaseUrl, "run_stream", "run-stream");
  const refreshRunStream = (runId: string): void => runStreamEvents.emit({ runId, kind: "refresh" });
  const turnStream = createTurnStream({
    onDelta: (runId, text, offset, startOffset) => emitRunText(runStreamEvents, runId, text, offset, startOffset),
    onReasoning: (runId, block, text, offset) => emitRunReasoning(runStreamEvents, runId, block, text, offset),
    onChange: refreshRunStream,
  });
  const stopStreamSync = runStreamEvents.subscribe((event) => {
    if (event.kind !== "sync") return;
    const text = turnStream.snapshot(event.runId);
    const startOffset = turnStream.startOffset(event.runId);
    const offset = Math.max(event.offset, startOffset);
    if (text) emitRunText(runStreamEvents, event.runId, text.slice(offset - startOffset), offset, startOffset);
    for (const block of turnStream.reasoning(event.runId)) {
      const sent = event.reasoning?.[reasoningKey(block)] ?? 0;
      if (block.text.length > sent) emitRunReasoning(runStreamEvents, event.runId, block, block.text.slice(sent), sent);
    }
  });
  runs.onTerminal((run) => refreshRunStream(run.id));
  const sessionStateBus: SessionStateBus = createPostgresSessionStateBus(databaseUrl);
  const ledgerEventBus: LedgerEventBus = createPostgresLedgerEventBus(databaseUrl);
  const activityStore: RunActivityStore = createPostgresRunActivityStore(databaseUrl);
  const runActivity: RunActivityStore = {
    ...activityStore,
    async append(runId, entry) {
      await activityStore.append(runId, entry);
      refreshRunStream(runId);
    },
  };
  const deploySecretKey = deriveConnectorKey(connectorSecretKey, "deploy-secrets");
  const sealedArtifactMap = <T extends object>(table: string, fields: SecretFields<T>) =>
    deployRecords(artifactMap<T>(table), deploySecretKey, fields);
  const deployStore = createDeployStore({
    deployments: artifactMap<PublishedApp>("deployments"),
    deploySecretKey,
    drafts: artifactMap<AppDraft>("deployment_drafts"),
    thumbnails: artifactMap<AppThumbnail>("deployment_thumbnails"),
    pg: pgArtifactMap.pool,
    touchDebounceMs: deployTouchDebounceMs(config.deployIdleTtlMs),
    git: {
      repoRoot: config.deployGitDir,
      archiveStore: artifactMap<DeployGitArchive>("deploy_git_repos"),
      ...(byteBucket ? { archiveBytes: durableBytes("deploy-git/", "deploy-git") } : {}),
    },
  });
  const deployGitSecret = config.signingSecret;
  const deployGitBase = config.apiBaseUrl;
  const deployAppEnv =
    deployGitSecret && deployGitBase
      ? {
          appEnv: async (publishedApp: PublishedApp): Promise<Record<string, string>> => {
            const orgScope = scopeId("org", config.orgId);
            const tenant = ambientTenant();
            const credentials = appCredentialSlugs(
              await serviceCreds.listServiceCredentials(orgScope),
              await appCredentialGrants(publishedApp, {
                tenant,
                orgScope,
                acl,
                teams,
              }),
            );
            return {
              VIEWER_IDENTITY_KEY: viewerIdentityKey(deployGitSecret, publishedApp.id),
              AGENT_API_URL: deployGitBase,
              AGENT_CREDENTIAL_TOKEN: await mintCapabilityToken(
                {
                  actorId: publishedApp.createdBy,
                  scopeId: personalScope(publishedApp.createdBy),
                  aud: CREDENTIAL_BROKER_AUD,
                  credentials,
                  deployment: publishedApp.id,
                  exp: Date.now() + APP_CREDENTIAL_TTL_MS,
                },
                config.capabilitySecret ?? deployGitSecret,
                config.capabilityTokenCompression,
              ),
            };
          },
        }
      : {};
  const renderDeployBodies = sealedArtifactMap("render_deploy_bodies", renderDeploySecrets);
  const renderArtifacts =
    config.deployProvider === "render"
      ? createRenderDeployArtifacts({
          baseUrl: config.apiBaseUrl ?? "",
          signingSecret: config.signingSecret ?? "",
          store: artifactMap<StoredRenderDeployCredential>("render_deploy_credentials"),
          deployStore,
        })
      : undefined;
  const buildRenderDeploy = (): DeployProvider => {
    const render = config.renderDeploy;
    if (!render.apiKey || !render.workspaceId || !config.apiBaseUrl || !config.signingSecret || !renderArtifacts)
      throw new Error(
        "Render app deployment requires RENDER_API_KEY, RENDER_WORKSPACE_ID, PUBLIC_API_URL, and CORE_SIGNING_SECRET",
      );
    const sharedClient =
      renderClient &&
      config.renderSandbox.apiKey === render.apiKey &&
      config.renderSandbox.workspaceId === render.workspaceId
        ? renderClient
        : undefined;
    return createRenderDeployProvider({
      ...render,
      ...(sharedClient ? { sandboxClient: sharedClient } : {}),
      store: renderDeployBodies,
      ...deployAppEnv,
      artifacts: renderArtifacts,
      advisoryLock,
      onError: sandboxOnError,
    });
  };
  const buildAwsDeploy = (): DeployProvider =>
    createAwsDeployProvider({
      ...config.awsDeploy,
      ...(!config.awsDeploy.dataBucket && config.awsSandbox.s3Bucket ? { dataBucket: config.awsSandbox.s3Bucket } : {}),
      advisoryLock,
      store: artifactMap<StoredDeployBody>("aws_deploy_bodies"),
      onError: sandboxOnError,
    });
  if (config.deployProvider === "fly" && config.flyDeploy.sharedAppName && !config.flyDeploy.wireguardPeers)
    throw new Error("Fly shared apps require FLY_DEPLOY_WIREGUARD_PEERS for private connectivity");
  const flyTunnel =
    config.deployProvider === "fly" && config.flyDeploy.wireguardPeers
      ? createFlyTunnelManager({
          peers: parseFlyWireguardPeers(config.flyDeploy.wireguardPeers),
          claims: processMap<FlyPeerClaim>("fly_peer_claims"),
          metadataUri: config.flyDeploy.metadataUri ?? "",
          executable: "wireproxy",
          port: 18096,
        })
      : undefined;
  const buildDeployProvider: Record<Config["deployProvider"], () => DeployProvider> = {
    aws: buildAwsDeploy,
    render: buildRenderDeploy,
    docker: () => createDockerDeployProvider({ onError: sandboxOnError }),
    fly: () =>
      createFlyDeployProvider({
        ...config.flyDeploy,
        ...(flyTunnel ? { privateTransport: flyTunnel } : {}),
        configStore: sealedArtifactMap("fly_deploy_configs", flyConfigSecrets),
        portStore: processMap<string>("fly_deploy_ports"),
        onError: sandboxOnError,
      }),
    porter: () =>
      createPorterDeployProvider({
        ...config.porterDeploy,
        advisoryLock,
        store: artifactMap<StoredPorterDeployBody>("porter_deploy_bodies"),
        onError: sandboxOnError,
      }),
    e2b: () => {
      const e2b = config.e2bSandbox;
      return createE2bDeployProvider({
        client: e2bClient("apps"),
        ...(e2b.namePrefix ? { namePrefix: e2b.namePrefix } : {}),
        advisoryLock,
        store: sealedArtifactMap("e2b_deploy_bodies", e2bDeploySecrets),
        onError: sandboxOnError,
      });
    },
  };
  const deployProvider: DeployProvider = buildDeployProvider[config.deployProvider]();
  if (config.deployProvider === "aws" && !config.awsDeploy.dataBucket && !config.awsSandbox.s3Bucket) {
    console.warn(
      "[wiring] aws deploy: no data bucket resolved (AWS_DEPLOY_DATA_BUCKET unset, sandbox is not aws) — deployed apps have NO durable /data",
    );
  }
  const adminGrantStore = createAdminGrantStore(createPostgresAdminGrantStore(databaseUrl), {
    seed: parseAdminGrants(config.adminGrants, config.orgId) ?? [],
    seedsTenant: (tenant) => tenant.id === bootTenant(),
    beforeSeed: (grants) =>
      Promise.all(grants.map((g) => users.record({ id: g.principalId, source: "admin", at: Date.now() }))),
  });
  const emailAuthMembers = config.emailAuthPrincipals?.map((principalId) => ({
    principalId,
    displayName: principalId,
    type: "internal" as const,
  }));
  const signInSources = { identity, sessions, users, ...(emailAuthMembers?.length ? { emailAuthMembers } : {}) };
  const directory = withSignInMembers(createPostgresDirectoryStore(databaseUrl), signInSources);
  const admin = createAdminService(adminGrantStore, {
    trustedOidcAdminIssuer: config.trustedOidcAdminIssuer,
    ...(config.trustedOidcAdminRole ? { trustedOidcAdminRole: config.trustedOidcAdminRole } : {}),
    memberTenants: async (principal) => ((await directory.tenantsForPrincipal?.(principal)) ?? []).map(({ id }) => id),
    users,
  });
  const selfServe = config.workspaceProvisionerUrl
    ? createSelfServe(
        createPgPool(databaseUrl),
        provisionWorkspace.bind(null, config.workspaceProvisionerUrl, provisionerSigningKey(config.signingSecret!)),
      )
    : undefined;
  const { strategy: memoryStrategy, memory } = createMemoryStrategy(config.memoryStrategy, {
    agent,
    memory: baseMemory,
    captureQuietMs: config.memoryCaptureQuietMs,
    ...(config.memoryCaptureMaxTurns !== undefined ? { captureMaxTurns: config.memoryCaptureMaxTurns } : {}),
    onCaptureError: (e, scope) =>
      recordAmbientError({ category: "memory", code: "capture_failed", message: errMessage(e), scopeLabel: scope }, e),
  });
  const vouchedInternalEmails = async (emails: readonly string[]): Promise<Set<string>> => {
    await identity.refresh();
    const internal = emails.filter((email) => identity.isInternal(identity.classify(email)));
    const allowed = (email: string) =>
      config.emailAuthPrincipals?.includes(email) === true ||
      Boolean(config.emailAuthDomain && email.endsWith(`@${config.emailAuthDomain}`));
    const rest = internal.filter((email) => !allowed(email));
    const listed = rest.length ? await directory.getMany(rest) : new Map();
    return new Set(internal.filter((email) => allowed(email) || listed.get(email)?.type === "internal"));
  };
  const vouchedInternalEmail = async (email: string) => (await vouchedInternalEmails([email])).has(email);
  const isActiveMember = (principalId: string) => identity.isInternal(identity.classify(principalId));
  const sharedChats = createSharedChats({
    sessions,
    files,
    acl,
    runs,
    get approvals() {
      return approvals;
    },
    advisoryLock,
    member: (principalId) => {
      const principal = identity.classify(principalId);
      return identity.isInternal(principal) ? principal : null;
    },
  });
  const managedGroups = sharedChats.directory;
  const currentSharedScopes = (principalId: string, scopes: readonly ScopeId[]) =>
    currentSharedScopesOf({ managedGroups, directory, identity }, principalId, scopes);
  const personaStore = createPostgresPersonaStore(databaseUrl);
  const personas = createPersonaService({
    store: personaStore,
    orgScope: scopeId("org", config.orgId),
    teams,
    sessions,
    isActive: isActiveMember,
    memberOf: currentSharedScopes,
    config: configStore,
    settingModelId: async (scope) => {
      const settings = await readChatRuntimeSettings(configStore, runtimeOrgScope, scope, fallback);
      await hydrateRuntimeCandidates(settings.catalogModelIds, hydrateModelCatalog);
      return effectiveChatSetting(settings, fallback).settingModelId;
    },
    keychain,
    ...(agent.oneShot
      ? {
          suggestModel: (system, prompt) => agent.oneShot!(system, prompt, "persona_suggest"),
        }
      : {}),
    hasApp: (personaId) => slackInstallation.hasPersonaApp(personaId),
  });
  const personaHandover = createPersonaHandover({
    store: personaStore,
    isActive: isActiveMember,
    orgAdmins: async () => (await admin.listGrants(ambientTenant())).filter((grant) => grant.role === "org_admin"),
    auditLog,
  });
  const canReadScope = createCanReadScope({ managedGroups, directory, identity, teams, sessions, personas });
  const writeMembership = { managedGroups, directory, identity, teams, personas };
  const canWriteScope = createCanWriteScope(writeMembership);
  const isOrgAdmin = async (principalId: string): Promise<boolean> =>
    (await admin.adminStatusOf(ambientTenant(), identity.classify(principalId))).role === "org_admin";
  const canManageScope = createCanManageScope({ managedGroups, directory, identity, sessions, personas });
  const managesArtifactHome = createManagesArtifactHome(
    { managedGroups, directory, identity, teams, personas },
    canManageScope,
  );
  const currentScopeMembers = createCurrentScopeMembers({ managedGroups, directory, identity });
  const completeMembers = createCurrentScopeMembers({ managedGroups, directory, identity }, true);
  const isCurrentSharedScopeMember = Object.assign(
    createIsCurrentSharedScopeMember({ managedGroups, directory, identity }),
    { many: currentSharedScopes },
  );
  membership.canReadScope = canReadScope;
  membership.canManageScope = canManageScope;
  membership.canUseSandboxScope = async (actorId, scopeId) =>
    identity.isInternal(identity.classify(actorId)) &&
    ((await isOrgAdmin(actorId)) || (await canWriteScope(actorId, scopeId)));
  membership.managesArtifactHome = managesArtifactHome;
  const deliveries = withOffChatRecipients(
    withWebTranscriptDeliveries(createPostgresDeliveryStore(databaseUrl), sessions, runs, sessionStateBus),
    {
      directory,
      sessions,
      signInMembers: () => signInMembers({ identity, ...(emailAuthMembers?.length ? { emailAuthMembers } : {}) }),
    },
  );

  const deployService = createDeployService({
    deliveries,
    deployAppsDomain: config.awsDeploy.appsDomain,
    publicLinksAvailable: !!(config.awsDeploy.appsDomain && config.awsDeploy.gateSecret),
    publicWebUrl: config.publicWebUrl,
    deployStore,
    provider: deployProvider,
    deployDir: join(config.dataDir, "deployments"),
    auditLog,
    acl,
    leaderLease,
    advisoryLock,
    canReadScope,
    canWriteAnyScope: createCanWriteAnyScope(writeMembership),
    externalSharingAllowed: (ownerScopeId) => externalAppSharingAllowed(featureFlags, ownerScopeId),
    canManageEmail: async (email) =>
      (await vouchedInternalEmail(email)) ||
      (identity.isInternal(identity.classify(email)) && identity.externalMember(email) !== undefined),
    managesArtifactHome,
    isOrgAdmin,
    ...deployAppEnv,
  });
  const environments = createPostgresEnvironmentStore(databaseUrl);
  const monitors = createMonitorStore(artifactMap<Monitor>("monitors", ["ownerScopeId"]));
  const loopStore = createLoopStore(artifactMap<Loop>("loops"));
  const loopItemsMap = artifactMap<LoopItem>("loop_items", ["loopId"]);
  const publishLoopEvent = (event: import("./loops/ledger-events.ts").LedgerEvent): void => {
    void (async () => {
      const tenantId = boundTenant() ?? bootTenant();
      const owner = (await loopStore.get(event.loopId))?.owner;
      if (owner) ledgerEventBus.emit({ ...event, owner, ...(tenantId ? { tenantId } : {}) });
    })().catch(reportFailureAs("loops: publish ledger event", undefined, event.loopId));
  };
  const loopItems = createLoopItemLedger(loopItemsMap, publishLoopEvent, {
    lock: advisoryLock,
    accepts: async (id) => {
      const loop = await loopStore.get(id);
      return Boolean(loop && loop.state !== "archived");
    },
  });
  const loopOutputs = createLoopOutputStore(artifactMap<LoopOutput>("loop_outputs", ["itemId"]), (output) =>
    publishLoopEvent({ loopId: output.loopId, itemId: output.itemId, op: "ready", at: Date.now() }),
  );
  const loopGrants = createShipGrantStore(artifactMap<ShipGrant>("loop_ship_grants"));
  const cronChanged: { notify?: (id: string) => void } = {};
  const cronFires = createPostgresCronFireStore(databaseUrl);
  const cronsBase = createCronStore(artifactMap<Cron>("crons", ["ownerScopeId", "sharedFrom"]), {
    staleRunningMs: config.runMaxAgeMs,
    fires: cronFires,
  });
  const crons: CronStore = {
    ...cronsBase,
    async create(input) {
      const cron = await cronsBase.create(input);
      cronChanged.notify?.(cron.id);
      return cron;
    },
    async update(id, patch) {
      const cron = await cronsBase.update(id, patch);
      cronChanged.notify?.(id);
      return cron;
    },
    async updateLinked(id, patch, linked) {
      const updated = await cronsBase.updateLinked(id, patch, linked);
      for (const cron of updated) if (cron.enabled && !cron.archived) cronChanged.notify?.(cron.id);
      return updated;
    },
    async setEnabled(id, enabled) {
      await cronsBase.setEnabled(id, enabled);
      cronChanged.notify?.(id);
    },
  };
  const webhooks = createWebhookStore(
    artifactMap<Webhook>("webhooks", ["ownerScopeId"]),
    artifactMap<WebhookHistory>("webhook_history"),
  );
  const chatCardRoutes: Record<string, (request: TurnRequest) => Destination | undefined> = Object.fromEntries(
    [{ surface: GENERIC_CHAT }, DISCORD_HOST, ANDO_HOST, TEAMS_HOST].map((host) => [
      host.surface,
      (request: TurnRequest) => genericChatApprovalCardRoute(host, request),
    ]),
  );
  const approvalGrants = createPostgresMap<CommandApprovalGrant>(pgArtifactMap.pool, "approval_grants", [], {
    foldColumns: { actorId: "actor_id", sessionId: "session_id" },
  });
  const approvals = createApprovalStore(
    artifactMap<PendingApprovalRecord>("approvals", ["sessionId", "cardTo"]),
    deliveries,
    { slack: slackApprovalCardRoute, ...chatCardRoutes },
    sessions,
    async (request, sessionId) => {
      const destination = automationDestination(request);
      const generic = destination && chatCardRoutes[destination.type]?.(request);
      if (generic) return generic;
      if (request.origin?.kind === "automation" && request.origin.destination?.type === "web") return undefined;
      const session = await sessions.get(sessionId);
      if (session?.surface === "web" || session?.surface === "swarm") return undefined;
      return slackApprovalCard({ personas, errors }, request, session);
    },
  );
  let securityScreener = overrides.securityScreener;
  if (!securityScreener && config.securityScreen !== "off" && config.securityScreenProxy) {
    securityScreener = createSecurityScreenProxy({
      ...config.securityScreenProxy,
      timeoutMs: config.securityScreenTimeoutMs,
    });
  }
  const layerEnv = config.layerEnv ?? {};
  const layerBrokerCache = new Map<string, AwsRoleBroker>();
  const layerBrokerFor = (tool: BrokeredLayerTool): AwsRoleBroker | undefined => {
    const override = overrides.credentialBrokers?.[tool.service];
    if (override) return override;
    const roleArn = layerEnv[tool.broker.roleArnEnv];
    if (!roleArn) return undefined;
    const region = (tool.broker.regionEnv ? layerEnv[tool.broker.regionEnv] : undefined) ?? tool.broker.region;
    if (!region) return undefined;
    const key = JSON.stringify([roleArn, region, tool.broker.sessionActions]);
    let broker = layerBrokerCache.get(key);
    if (!broker) {
      broker = createAwsRoleBroker({ roleArn, region, sessionActions: tool.broker.sessionActions });
      layerBrokerCache.set(key, broker);
    }
    return broker;
  };
  const canActInScope = withAmbientWakes(canWriteScope, config.externalSlackPolicies);
  const prepareSessionRequest = async (request: Parameters<RunStore["enqueue"]>[0]["request"]) => {
    const scope = resolution.scopeFor(request.conversation, request.actor);
    if (!(await canActInScope(request, scope))) throw new Error("session actor no longer has scope access");
    const ref = request.conversation.channelRef;
    if (request.conversation.kind !== "group" || !ref || !managedGroups.recognizes(ref)) return request;
    const version = await managedGroups.version(ref);
    const audience = await currentScopeMembers(scope);
    if (
      !version ||
      !audience ||
      !rosterAdmits(
        audience.map((p) => p.id),
        request.actor.id,
        scope,
      )
    )
      throw new Error("session owner is no longer a member of this shared chat");
    return {
      ...request,
      scopeVersion: version,
      sessionParticipantIds: audience.map((p) => p.id),
      conversation: { ...request.conversation, audience, publishMembers: audience },
    };
  };
  const runtimeDeps: RuntimeDeps = {
    config: configStore,
    get baseModelDefault() {
      return fallback.modelId;
    },
    providerKeys: providerKeysPresent(config),
    modelCredentials,
    modelCredentialFetch: overrides.modelCredentialFetch,
    refreshModels,
    userModelCredentials,
    modelRoutes,
  };
  const personalAuthorization = async () => {
    const { actorId, modelAccount, personalKeys } = currentModelRequestContext();
    return personalKeys && actorId
      ? (await personalRuntimeAccess({ deps: runtimeDeps }, actorId, modelAccount))?.authorize
      : undefined;
  };
  const sessionMailbox = createSessionMailbox(artifactMap<SessionMessage>("session_mailbox", ["recipientId", "wake"]));
  const sessionSyscalls = createSessionSyscalls({
    personas,
    featureFlags,
    mailbox: sessionMailbox,
    sessions,
    runs,
    signals: runSignals,
    steerRun: (run, signal) => app.steerRun(run, signal),
    resolveDedupedSteer: (dedupeKey, threadRef) => app.resolveDedupedSteer(dedupeKey, threadRef),
    maxAttempts,
    advisoryLock,
    prepareRequest: prepareSessionRequest,
    authorize: (target, request) => canActInScope(request, target.scopeId),
    reaches: (target, request, from) => ambientWakeReaches(sessions, request, target, from),
    roomAudience: (capability) => app.roomAudience(capability),
    conversations: {
      search: (input) => app.searchConversations(input),
      list: (viewer) => app.listSessions(viewer),
      canReadRoomSession: (session, capability, members) => app.canReadRoomSession(session, capability, members),
      start: (actorId, input) => startSession(app, sessions, actorId, input),
      listPins: (tenant, scope, viewer, opts) => app.listScopePins(tenant, scope, viewer, opts),
      pin: (tenant, scope, sessionId, viewer) => app.pinScopeSession(tenant, scope, sessionId, viewer),
      unpin: (tenant, scope, sessionId, viewer) => app.unpinScopeSession(tenant, scope, sessionId, viewer),
    },
    async validateRuntime(input, scope) {
      const requested = {
        ...(input.model ? { modelId: input.model } : {}),
        ...(input.thinkingLevel ? { effortLevel: input.thinkingLevel } : {}),
        ...(typeof input.fastMode === "boolean" ? { fastMode: input.fastMode } : {}),
      };
      if (Object.keys(requested).length === 0) {
        await resolveRuntimeChoice(
          configStore,
          runtimeOrgScope,
          scope,
          fallback,
          requested,
          hydrateModelCatalog,
          "subagent",
        );
        return;
      }
      const error = await requestedRuntimeError(
        { deps: runtimeDeps },
        scope,
        requested,
        "subagent",
        input.model ? await personalAuthorization() : undefined,
      );
      if (error) throw new Error(error);
    },
    async defaultModel(scope) {
      return (await resolveRuntimeChoice(configStore, runtimeOrgScope, scope, fallback, {}, hydrateModelCatalog))
        .modelId;
    },
  });
  const uiState = artifactMap<PersistedUiState>("web_ui_state");
  const cachedMessages: Pick<SurfaceCache, "readMessages"> = {
    readMessages: (container, opts) => surfaceCache.readMessages(container, opts),
  };
  const surfaces = createSurfaceRegistry({
    surfaces: [
      createSlackSurface({ deliveries, surfaceCache: cachedMessages }),
      createGenericChatSurface({
        kind: DISCORD_HOST.surface,
        label: DISCORD_HOST.label,
        nativeFiles: DISCORD_HOST.nativeFiles,
        groupsAreExternal: DISCORD_HOST.groupsAreExternal,
        mentionSyntax: DISCORD_HOST.mentionSyntax,
        deliveries,
        surfaceCache: cachedMessages,
      }),
      createGenericChatSurface({
        kind: ANDO_HOST.surface,
        label: ANDO_HOST.label,
        nativeFiles: ANDO_HOST.nativeFiles,
        deliveries,
        surfaceCache: cachedMessages,
      }),
      createGenericChatSurface({
        kind: TEAMS_HOST.surface,
        label: TEAMS_HOST.label,
        noFiles: TEAMS_HOST.noFiles,
        deliveries,
        surfaceCache: cachedMessages,
      }),
      ...(config.genericChat
        ? [
            createGenericChatSurface({
              kind: GENERIC_CHAT,
              deliveries,
              surfaceCache: cachedMessages,
              ...(config.genericChat.label ? { label: config.genericChat.label } : {}),
              ...(config.genericChat.mark ? { mark: config.genericChat.mark } : {}),
              url: config.genericChat.url,
            }),
          ]
        : []),
    ],
  });
  const promptSnapshots = artifactMap<PromptSnapshot>("prompt_snapshots");
  const inviteMailer =
    config.resendApiKey && config.emailFrom ? resendMailer(config.resendApiKey, config.emailFrom) : undefined;
  const heldPushes = artifactMap<AddressedReplyNotice>("held_pushes");
  const apns = config.apns
    ? createApnsPush({
        devices: artifactMap<ApnsDeviceRecord>("apns_devices", ["principalId"]),
        activity: artifactMap<WebActivityRecord>("web_activity"),
        held: heldPushes,
        unread: async (pairs) => (await sessions.getForParticipants(pairs)).map((s) => s?.unread === true),
        key: config.apns,
      })
    : undefined;
  const sendNotices = createNoticeSender({
    bus: sessionStateBus,
    desktop: () => enabledPeople(featureFlags, "web_notifications"),
    ...(apns ? { push: apns.send } : {}),
  });
  const inProcessApi: InProcessApi = {};
  const orchestratorDeps: OrchestratorDeps = {
    admitWatch: (...args) => watchers.admit(...args),
    advisoryLock,
    admittedWork,
    sessionStateBus,
    uiState,
    externalSlackPolicies: config.externalSlackPolicies,
    sessionSyscalls,
    refreshModels,
    identity,
    users,
    resolution,
    config: configStore,
    defaultTurnWallClockMs: config.turnWallClockMs,
    userModelCredentials,
    ownModelProviders,
    brandingDefault: config.brandingDefault,
    surfaces,
    sessions,
    files,
    toolOutput,
    autoPilot,
    sandbox,
    sandboxResources,
    swarms,
    connectorTokens,
    auditLog,
    budget,
    agent,
    memory,
    deploy: deployService,
    acl,
    admin,
    mcp: mcpToolService,
    execTimeoutMs: config.execTimeoutDefaultMs,
    execTimeoutCeilingMs: config.execTimeoutMaxMs,
    approvalSummaryTimeoutMs: config.approvalSummaryTimeoutMs,
    securityScreenTimeoutMs: config.securityScreenTimeoutMs,
    securityScreener,
    backgroundJobTtlMs: config.backgroundJobTtlMs,
    backgroundJobTtlMaxMs: config.backgroundJobTtlMaxMs,
    sandboxCapabilityTtlMs: config.sandboxCapabilityTtlMs,
    signingSecret: config.signingSecret,
    capabilitySecret: config.capabilitySecret,
    capabilityTokenCompression: config.capabilityTokenCompression,
    apiBaseUrl: config.apiBaseUrl,
    inProcessApi,
    publicWebUrl: config.publicWebUrl,
    chatWebUrl: config.chatWebUrl,
    webhookPublicUrl: config.publicUrl,
    memoryPolicy: { recall: config.memoryRecall, capture: config.memoryCapture, card: config.memoryCard },
    memoryStrategy,
    skills,
    skillBundles,
    skillsReady,
    errors,
    signals: runSignals,
    turnStream,
    runActivity,
    runs,
    blobTransfer,
    featureFlags,
    teams,
    credentialUsage,
    resolveConnectorClient: resolveClient,
    keychain,
    serviceCreds,
    deliveries,
    approvals,
    approvalGrants,
    promptSnapshots,
    processes,
    monitors,
    crons,
    notebookOnlyMemory: (threadRef) => memoryTidy.managesThread(threadRef),
    webhooks,
    resolveSessionRuntime,
    directory,
    isCurrentSharedScopeMember,
    currentScopeMembers: completeMembers,
    managedGroups,
    personas,
    ...(config.surfaceDebugFooter ? { surfaceDebugFooter: true } : {}),
    ...(decisions
      ? {
          replyCheck: createReplyCheck(decisions, decide),
          decide,
          steer: createSteering(decisions, decisionBackend, auditLog, async () => {
            const model = (await modelRoutes.companyGateway())?.models[modelRoutes.utilityModelId()];
            return model ? builtInSteerRule(model) : undefined;
          }),
        }
      : {}),
    environments,
    brokeredTools,
    deploymentLayer,
    layerBrokerFor,
  };
  const orchestrator = createOrchestrator(orchestratorDeps);

  const recoveryAdminBase = config.chatWebUrl?.replace(/\/$/, "");
  const recoveryAdminUrlFor = recoveryAdminBase
    ? (sessionId: string): string | undefined =>
        isUuid(sessionId) ? adminSessionUrl(recoveryAdminBase, sessionId) : undefined
    : undefined;
  const runResultRecovery = wireRunResultDeliveries(
    runs,
    deliveries,
    recoveryAdminUrlFor,
    sessions,
    genericChatRunNotice,
  );
  const idempotency = createIdempotencyStore(
    createPostgresMap<IdempotencyRecord>(pgArtifactMap.pool, "idempotency", [], { versioned: false }),
    { leaseTtlMs: config.leaseTtlMs, heartbeatIntervalMs: config.heartbeatIntervalMs },
  );
  const gitSkillFetcher = createGitFetcher({
    allowLocalRepos: !config.production,
    resolveAuth: (pack) =>
      resolvePackAuth(
        {
          serviceCredential: async (slug) => {
            const record = nonDeploymentCredential(
              await serviceCreds.getServiceCredentialSecret(scopeId("org", config.orgId), slug),
            );
            return record && record.delivery !== "env" ? record : undefined;
          },
          connectorToken: async (host, principalId) =>
            (await keychain.connectorAccessToken(host, principalId)) ?? undefined,
        },
        pack,
      ),
  });
  const skillFetcher = packFetcherByKind({
    git: gitSkillFetcher,
    mcp: createMcpPackFetcher({
      servers: mcpServers,
      clientFor: (server) =>
        createMcpClient({ url: server.url, auth: mcpServerAuth(server), maxResponseBytes: PACK_LIMITS.maxTotalBytes }),
    }),
  });
  const reaper: Reaper = createReaper(runs, {
    intervalMs: config.reaperIntervalMs,
    leaderLease,
    maxAgeMs: config.runMaxAgeMs,
    errors,
  });
  const engaged = createEngagedRegistry();
  let reapInFlight = false;
  let lastReapAt = 0;
  const REAP_POKE_COOLDOWN_MS = 1_000;
  const pokeReaper = (): void => {
    if (reapInFlight || Date.now() - lastReapAt < REAP_POKE_COOLDOWN_MS) return;
    reapInFlight = true;
    void leaderLease
      .hold(REAPER_LEASE_KEY, () => reaper.sweep())
      .catch(swallowAs("wake: reaper poke", null))
      .finally(() => {
        reapInFlight = false;
        lastReapAt = Date.now();
      });
  };
  const passiveMemoryEnabled = config.memoryCapture !== "off" && config.memoryStrategy !== "agent-only";
  const surfaceCache: SurfaceCache = createPostgresSurfaceCache(databaseUrl, {
    claimMemoryOnIngest: !passiveMemoryEnabled,
  });
  const channelPolicy: ChannelPolicyStore = createPostgresChannelPolicyStore(databaseUrl);
  const ambientJudgments: AmbientJudgmentStore = createPostgresAmbientJudgmentStore(databaseUrl);
  const ackEmojiPicks: AckEmojiPickStore = createPostgresAckEmojiPickStore(databaseUrl);
  const providerKeys = directProviderAvailability;
  const subagentMail = {
    sessions,
    runs,
    maxAttempts,
    mailbox: sessionMailbox,
    prepareRequest: prepareSessionRequest,
    deliveries,
    signals: runSignals,
    advisoryLock,
    monitors,
    featureFlags,
    harness: { list: (scopeId: string) => harness.list(scopeId) },
  };
  const appDeps: AppDeps = {
    ...(config.genericChat?.webContinuation ? { linkedWebContinuation: { issuer: config.genericChat.issuer } } : {}),
    inviteMailer,
    errors,
    settleTreeWakes: (root, botRunsOnly) => settleTreeWakes(subagentMail, root, botRunsOnly),
    teams,
    externalSlackPolicies: config.externalSlackPolicies,
    admittedWork,
    shutdown: () => turnWaitShutdown.signal,
    resourceSearch: createPostgresResourceSearch(pgArtifactMap.pool),
    swarms,
    identity,
    users,
    publicWebUrl: config.publicWebUrl,
    chatWebUrl: config.chatWebUrl,
    sessions,
    orchestrator,
    surfaces,
    runs,
    maxAttempts,
    turnStream,
    runStreamEvents,
    runActivity,
    signals: runSignals,
    modelCredentials,
    userModelCredentials,
    modelRegistry,
    refreshModels,
    customProviders,
    refreshCustomProviders,
    mcpServers,
    mcpToolService,
    modelCredentialFetch: overrides.modelCredentialFetch,
    acl,
    admin,
    isOrgAdmin,
    skills,
    skillPacks,
    skillFetcher,
    skillBundles,
    advisoryLock,
    auditLog,
    config: configStore,
    crons,
    webhooks,
    deliveries,
    directory,
    ...(emailAuthMembers?.length ? { emailAuthMembers } : {}),
    managedGroups,
    sharedChats,
    personas,
    personaHandover,
    environments,
    deploy: deployService,
    deployAppsDomain: config.awsDeploy.appsDomain,
    appGitPrincipals: renderArtifacts,
    deploymentLayer,
    processes,
    monitors,
    sandbox,
    files,
    approvals,
    approvalGrants,
    continueApproval: (decision, actorId) => continueApproval(decision, actorId),
    sessionStateBus,
    ledgerEventBus,
    contextRequests: artifactMap<SurfaceContextRequest>("context_requests"),
    engaged,
    reaperPoke: pokeReaper,
    surfaceCache,
    channelPolicy,
    ...(agent.judge
      ? {
          ambientJudge: (s: string, pr: string, signal?: AbortSignal) => agent.judge!(s, pr, signal, "ambient_judge"),
        }
      : {}),
    ...(agent.summarizeCronEdit
      ? { summarizeCronEdit: (change: string, signal?: AbortSignal) => agent.summarizeCronEdit!(change, signal) }
      : {}),
    ambientJudgments,
    ackEmojiPicks,
    judgeModelId: utilityModelId,
    runtimeFallback: fallback,
    providerKeys,
    runWaitMs: config.runWaitMs,
  };
  const app = createApp(appDeps);
  const inboxRealtime = createInboxRealtime({
    loops: loopStore,
    items: loopItems,
    enqueue: (loop, entries) => loopIngress.enqueueConversation(loop, entries),
  });
  const keychainApprovals = createKeychainApprovals({
    keychain,
    app,
    identity,
    sessions,
    audit: auditLog,
    deliveries,
    resume: (ask, grant) => askResolution(ask, grant),
  });
  const jobQueue = createPgBossCronQueue(databaseUrl, undefined, config.cronFireConcurrency, {
    name: "watch-check",
    cron: `*/${checkMinutes} * * * *`,
    run: (row): Promise<void> => admittedWork.run(() => watchers.run(row)),
  });
  const watchers = createWatchers({
    workers: config.workers,
    store: createPostgresMap<Watcher>(pgArtifactMap.pool, "watchers", [], { versioned: false }),
    pg: pgArtifactMap.pool,
    enqueue: jobQueue.enqueueCheck,
    errors,
    completeMembers,
    runtimeError: (scope, runtime) => availableRuntimeError({ deps: runtimeDeps }, scope, runtime),
    connector: watchConnectors({ directory, keychain, identity, acl, serviceCreds, auditLog }, config),
    active: (owner) => activePrincipal({ identity }, owner),
    isOrgAdmin,
    lock: advisoryLock,
    app,
  });
  const slackCore = createSlackCoreClient({
    admin,
    auditLog,
    enqueueCheck: jobQueue.enqueueCheck,
    shutdown: () => turnWaitShutdown.signal,
    identity,
    memory,
    keychainApprovals,
    surfaceCache,
    taskAcknowledgements: artifactMap<TaskAckState>("slack_task_acknowledgements"),
    sessionStatus: artifactMap<SlackSessionStatusState>("slack_session_status"),
    statusActivity: {
      work: createSessionWork({ runs, sessions, ...(processes ? { processes } : {}), monitors, deliveries }),
      chatWebUrl: config.chatWebUrl,
    },
    inboxEvent: (event) => inboxRealtime.onConversationEvent(event),
    app,
    leaderLease,
    stagedEnvelopes: artifactMap<StagedEnvelope>("slack_staged_envelopes"),
    config: configStore,
    runtimeFallback: fallback,
    blobTransfer,
    deliveryJobs: createSlackDeliveryJobs(pgArtifactMap.pool, deliveries),
    errors,
    runs,
    turnStream,
    ackPicks: ackEmojiPicks,
    ackModelId: utilityModelId,
    ...(config.brandingDefault ? { brandingDefault: config.brandingDefault } : {}),
    ...(agent.pickAckEmoji ? { pickAckEmoji: (t, c) => agent.pickAckEmoji!(t, c) } : {}),
  });
  runs.onTerminal((run) => {
    void runs
      .activeForThread(run.sessionId)
      .then((live) => void (live ?? engaged.settle({ tenantId: run.tenantId, threadRef: run.sessionId })))
      .catch(swallowAs("wake: settle on terminal", undefined));
  });
  runs.onTerminal((run) => {
    void app.replayOrphanedRunSignals(run.id).catch(swallowAs("wake: orphaned-signal replay", undefined));
  });
  runs.onTerminal((run) => {
    void (async () => {
      const session = await sessions.getByThread(run.sessionId);
      const at = run.finishedAt ?? Date.now();
      if (!session) {
        if (!(await runs.activeForThread(run.sessionId)))
          sessionStateBus.emit({ threadRef: run.sessionId, state: "idle", at });
        return;
      }
      const settle = async (target: Session): Promise<boolean> => {
        if (await runs.activeForThread(target.threadRef)) return false;
        const waiting = (await blockingApprovalSessions([target.id])).has(target.id);
        if (!waiting && !target.parentSessionId && (await sessionTreeWorking(sessions, runs, target))) return false;
        const participants = await sessions.participantsOf(target.id);
        sessionStateBus.emit({
          threadRef: target.threadRef,
          sessionId: target.id,
          state: waiting ? "awaiting_approval" : "idle",
          at,
          ...(participants.length ? { participants } : {}),
        });
        return true;
      };
      if (!(await settle(session))) return;
      const root = await stoppableRoot(sessions, session);
      if (root) await settle(root);
    })().catch(swallowAs("session-state: terminal emit", undefined));
  });
  watchReplyNotices({ bus: sessionStateBus, sessions, send: sendNotices });
  let lastSignalPrune = 0;
  const returnSessionRun = (run: Run) =>
    advisoryLock.withLock("session-tree-admission", () => returnSubagentRun(subagentMail, run));
  runs.onTerminal((run) => {
    if (isSubagentThreadRef(run.sessionId) || run.request.reportTo)
      void returnSessionRun(run).catch(swallowAs("sessions: return", undefined));
    void wakeForUnreadMail(subagentMail, run).catch(swallowAs("sessions: unread mail wake", undefined));
  });
  const sweepSessionReturns = async () => {
    let afterId: string | undefined;
    for (;;) {
      const batch = await runs.pendingReturns(100, afterId);
      if (!batch.length) return sweepUnreadMailWakes(subagentMail);
      const recover = swallowAs("sessions: recover return", undefined);
      for (const run of batch) await withTenant(run.tenantId, () => returnSessionRun(run)).catch(recover);
      afterId = batch.at(-1)!.id;
    }
  };
  const genericChatNotices = createGenericChatNotices({ deliveries });
  async function liftDirectorySyncDeactivation(email: string): Promise<void> {
    await identity.refresh(true);
    const { reactivated } = await identity.recordDirectorySync([], [email]);
    recordAuditManyInBinding(
      auditLog,
      reactivated.map((principalId) => ({
        at: Date.now(),
        principalId,
        action: "principal.reactivate",
        resource: "host-vouch",
        scopeLabel: orgScope,
      })),
    );
  }
  function chatRuntime(
    client: import("./surfaces/generic-chat/client.ts").GenericChatClient,
    accountTenant: (account: string) => Promise<string | undefined>,
  ) {
    const turns = createGenericChatTurns({
      app,
      client,
      blobs: slackCore,
      runs,
      turnStream,
      pickAckEmoji: slackCore.pickAckEmoji,
      shutdown: () => turnWaitShutdown.signal,
    });
    const inbound = createGenericChatInbound({
      accountTenant,
      client,
      stageBlob: slackCore.stageBlob,
      app,
      surfaceCache,
      isInternalEmail: async (email, vouchedByHost) => {
        if (!email.includes("@")) return false;
        if (!vouchedByHost) return vouchedInternalEmail(email);
        await identity.refresh();
        if (client.surface === GENERIC_CHAT && identity.deactivationSource(email) === "directory-sync")
          await liftDirectorySyncDeactivation(email);
        return identity.isInternal(identity.classify(email, false, true));
      },
      unansweredReply: genericChatNotices.unanswered,
      guestReply: genericChatNotices.guest,
      turns,
      registerGroup: (tenant, groupId, principalIds, observedAt) =>
        directory.upsertGroup(tenant, groupId, principalIds, client.surface, observedAt),
      onAction: createGenericChatApprovals({ client, app, keychainApprovals }).invoke,
    });
    const relay = createDeliveryRelay(deliveries, {
      type: client.surface,
      send: genericChatSender({ accountTenant, client, blobs: slackCore, app, keychainApprovals }),
      fail: (id, reason) => app.failDelivery(id, reason),
      claimMs: GENERIC_CHAT_CLAIM_MS,
      held: turns.held,
    });
    return { inbound, relay };
  }
  const partner =
    config.genericChat &&
    chatRuntime(createGenericChatClient(config.genericChat), (account) =>
      sessions.tenantLookup.externalOrgTenant(config.genericChat!.issuer, account),
    );
  const andoChat = createAndoClient();
  const ando = chatRuntime(andoChat, (account) => sessions.tenantLookup.tenantFor("ando_workspace", account));
  const andoInbound = createAndoInbound({ client: andoChat, app, dispatch: ando.inbound.dispatch });
  const teamsChat = createTeamsClient();
  const teamsRuntime = chatRuntime(teamsChat, (account) => sessions.tenantLookup.tenantFor("teams_tenant", account));
  const teamsInbound = createTeamsInbound({ client: teamsChat, app, dispatch: teamsRuntime.inbound.dispatch });
  const discord = createDiscordIntegration({
    pg: pgArtifactMap.pool,
    lock: advisoryLock,
    lease: leaderLease,
    secrets: secretStore(deriveConnectorKey(connectorSecretKey, "discord")),
    members: vouchedInternalEmails,
    links: principalLinks,
    handler: (getClient, accountTenant, canDm) => chatRuntime(createDiscordClient(getClient, canDm), accountTenant),
  });
  const heldPushSweeper =
    apns &&
    createSweeper(
      () => advisoryLock.tryWithLock("held-pushes", () => claimThenBind(heldPushes.claimTenants, apns.releaseDue)),
      60_000,
      { label: "held-pushes" },
    );
  const webTranscriptSweeper = createSweeper(() => deliveries.transcribeUndelivered("web"), 5_000, {
    label: "web transcripts",
  });
  const approvalDeliverySweeper = createSweeper(
    () => advisoryLock.withLock("approval-deliveries", () => approvals.deliverPending()),
    30_000,
    {
      label: "approval-deliveries",
      immediate: true,
    },
  );
  const sessionReturnSweeper = createSweeper(
    () => advisoryLock.tryWithLock("session-return-sweep", sweepSessionReturns),
    1_000,
    { label: "session-returns", immediate: true },
  );
  const runResultSweeper = createSweeper(
    () => advisoryLock.tryWithLock("run-result-sweep", () => runResultRecovery.sweep()),
    60_000,
    { label: "run-results" },
  );
  const orphanedSignalSweeper = createSweeper(
    async () => {
      await claimThenBind(runSignals.pendingRuns, async (runId) => {
        const run = await runs.get(runId);
        if (!run || isTerminal(run.status))
          await app.replayOrphanedRunSignals(runId).catch(swallowAs("sessions: recover signal", undefined));
      });
      if (Date.now() - lastSignalPrune > 60 * 60_000) {
        lastSignalPrune = Date.now();
        await runSignals.prune(7 * 24 * 60 * 60_000);
      }
    },
    config.reaperIntervalMs,
    { label: "orphaned-signals" },
  );
  const wakeSweep: WakeSweep = createWakeSweep(
    {
      async engagedSessions() {
        return engaged.list();
      },
      async sweepSession(threadRef, tenant) {
        const live = await runs.activeForThread(threadRef);
        if (!live) {
          pokeReaper();
          engaged.settle({ tenantId: tenant.id, threadRef });
          return 1;
        }
        return 0;
      },
    },
    { intervalMs: config.reaperIntervalMs, leaderLease },
  );
  orchestratorDeps.surfaceContext = createSurfaceContextPuller(app, {
    searchToken: async (source, viewer) =>
      source === "slack" && viewer
        ? ((await keychain.connectorAccessToken("slack.com", viewer, "personal")) ??
          (await keychain.connectorAccessToken("slack.com", viewer)) ??
          keychain.connectorAccessToken("slack.com", viewer, "company"))
        : null,
  });
  orchestratorDeps.channelPolicy = channelPolicy;
  orchestratorDeps.surfaceCache = surfaceCache;
  const resolveRecipient = (query: string) => app.resolveRecipient(query);
  const runTriggered = async (req: TurnRequest, queue?: RunStore["enqueue"]): Promise<TurnResult> => {
    const session = req.surfaceOrigin ? undefined : await sessions.getByThread(req.conversation.threadRef);
    const bound = session?.surface === "slack" ? session.surfaceBinding : undefined;
    if (!bound) return app.turn(req, undefined, queue);
    if (bound.audience === "internal") return app.turn({ ...req, surfaceOrigin: bound }, undefined, queue);
    const { access: _access, ...internal } = bound;
    return app.turn({ ...req, surfaceOrigin: { ...internal, audience: "internal" } }, undefined, queue);
  };
  const triggerDeps = {
    deliveries,
    idempotency,
    identity,
    run: runTriggered,
    directory,
    currentScopeMembers,
    managedGroups,
    personas,
    sessions,
    resolveRecipient,
  };
  const warmEveryMs = (backend: string) => (sandboxBackends[backend]?.profile.suspendsAfterIdleMs ?? Infinity) / 3;
  const soonestWarmMs = Math.min(...Object.keys(sandboxBackends).map(warmEveryMs));
  const harness = createHarnessSessions({
    store: harnessStore,
    sandbox,
    warmEveryMs: Math.min(config.backgroundJobTtlMaxMs / 2, soonestWarmMs),
    trigger: triggerDeps,
    deliveries,
    commandBus: createPostgresNotifyBus<{ id: string }>(databaseUrl, "qm_harness_command", "harness commands"),
    eventBus: createPostgresNotifyBus<{ id: string }>(databaseUrl, "qm_harness_event", "harness events"),
    busy: async (threadRef) => (await runs.inFlightForThread(threadRef)).length > 0,
    bridgeSource: () => readFile(join(config.skillsSeedDir, "harness/scripts/bridge.mjs"), "utf8"),
  });
  const archiveExpiries = artifactMap<ArchiveExpiry>("session_archive_expiries");
  const sessionArchives =
    config.sessionArchiveRetentionDays === undefined
      ? undefined
      : createSessionArchives({
          files,
          expiries: archiveExpiries,
          retentionDays: config.sessionArchiveRetentionDays,
          webUrl: config.publicWebUrl ?? config.publicUrl,
          sandbox,
          computers: sandboxResources,
          backends: sandboxBackends,
          liveHarnessSessions: (scopeId) => harness.list(scopeId),
          toolCallsOnComputer: (scopeId, sandboxId, since) => sessions.toolCallsOnComputer(scopeId, sandboxId, since),
          collectorSource: () => readFile(join(config.skillsSeedDir, "harness/scripts/collect-logs.mjs"), "utf8"),
        });
  const sessionArchiveSweeper = createSweeper(
    () =>
      claimThenBind(archiveExpiries.claimTenants, () =>
        sweepExpiredArchives({ files, expiries: archiveExpiries }, Date.now()),
      ),
    60 * 60_000,
    { label: "session archive retention", immediate: true },
  );
  orchestratorDeps.harness = harness;
  runs.onTerminal((run) => {
    void harness.threadFreed(run.sessionId).catch(swallowAs("harness: deliver on turn end", undefined));
  });
  const harnessWakeSweeper = createSweeper(
    () =>
      advisoryLock.tryWithLock("harness-wake-redrive", () =>
        claimThenBind(harnessStore.claimTenants, () => harness.sweep()),
      ),
    60_000,
    { label: "harness-wakes" },
  );
  const continueApproval = createApprovalContinuation({ ...triggerDeps, approvals });
  const expiredApprovalWake = createExpiredApprovalWake(triggerDeps);
  const askResolution = (ask: KeychainAsk, grant?: KeychainGrant) =>
    fireAskResolution(
      {
        ...triggerDeps,
        getCron: (id) => crons.get(id),
        getAsk: (id) => keychain.getAsk(id),
        getGrant: (id) => keychain.getGrant(id),
        sessionTree: sessions,
      },
      ask,
      grant,
    );
  const dropResolution = (drop: DropResolution) => fireDropResolution({ ...triggerDeps, sessionTree: sessions }, drop);
  const inboxClients = createSourceClients({
    tokens: keychain,
    ...(config.slack?.apiUrl ? { slackApiUrl: config.slack.apiUrl } : {}),
  });
  const loopFire: LoopFireService = createLoopFireService({
    admittedWork,
    crons,
    triageEnabledFor: (owner) => featureFlags.enabled("loop_triage", scopeId("personal", owner)),
    lock: advisoryLock,
    loops: loopStore,
    items: loopItems,
    outputs: loopOutputs,
    grants: loopGrants,
    files,
    inboxPass: createInboxPass({
      items: loopItems,
      errors,
      fetch: createConversationFetcher(inboxClients),
      discover: createDiscoverer(inboxClients),
      model: {
        verdict: (system, prompt) => agent.oneShot?.(system, prompt, "decision") ?? Promise.resolve(undefined),
        draft: async (system, prompt) => {
          const route = modelRoutes.servable(await modelRoutes.route(modelRoutes.baseModelId()));
          if (!route) return undefined;
          return oneShot("pi-inbox-draft", route.model, route.keys, system, prompt, {
            modelGateway: route.gateway,
            purpose: "decision",
          });
        },
      },
      ownerName: async (owner) => (await directory.get(owner))?.displayName || undefined,
    }),
    trigger: triggerDeps,
  });
  const loopIngress = createLoopIngress({
    enabledFor: (owner) => featureFlags.enabled("inbox_loops", scopeId("personal", owner)),
    sources: artifactMap<LoopIngress>("loop_ingress", ["loopId"]),
    deliveries: artifactMap<IngressDelivery>("loop_ingress_deliveries", ["queueKey"]),
    loops: loopStore,
    items: loopItems,
    outputs: loopOutputs,
    fire: loopFire,
    lock: advisoryLock,
    tenants: sessions.tenantLookup,
    ...(config.gmailPubSub?.topic
      ? { gmailConfig: config.gmailPubSub, gmailClient: createGmailPushClient(keychain, config.gmailPubSub) }
      : {}),
  });
  const loops: LoopServiceDeps = {
    lock: advisoryLock,
    store: loopStore,
    items: loopItems,
    outputs: loopOutputs,
    grants: loopGrants,
    fire: loopFire,
    crons,
    config: configStore,
  };
  const sweepAsks = createAskExpirySweep({ keychain, fire: askResolution, auditLog });
  let ingressMaintenance: Promise<void> | undefined;
  const suggestedActivityProfiles = artifactMap<SuggestedActivityProfile>("suggested_activity_profiles");
  const memoryTidy = createMemoryTidyService({
    store: artifactMap<MemoryTidyProfile>("memory_tidy_profiles"),
    memory: baseMemory,
    timezone: async (principalId) => (await suggestedActivityProfiles.get(principalId))?.timezone,
    crons,
    scheduler: { notifyChanged: (id) => scheduler.notifyChanged(id) },
  });
  const managedCronServices = () => [memoryTidy, suggestedActivities, todos];
  const scheduler = createScheduler({
    admittedWork,
    surfaceCache,
    skipFire: async (cron) => {
      for (const service of managedCronServices()) {
        const reason = await service.skipFire(cron);
        if (reason) return reason;
      }
      return undefined;
    },
    notebookOnlyMemory: (cron) => memoryTidy.manages(cron),
    managedByQm: async (cron) => {
      for (const service of managedCronServices()) if (await service.manages(cron)) return true;
      return false;
    },
    runtimeError: (scope, runtime) => availableRuntimeError({ deps: runtimeDeps }, scope, runtime, "cron"),
    deleteCron: (id) => app.deleteCron(id, { actorId: "system" }),
    cronOrigin: (cron) => app.cronOrigin(cron),
    advisoryLock,
    crons,
    ...triggerDeps,
    leaderLease,
    fireLoop: (loopId, fireKey, cronId, onClaimed) =>
      loopFire.fire(loopId, fireKey, cronId, onClaimed ? { onClaimed } : undefined),
    jobQueue,
    sweepAsks: async (now) => {
      if (!ingressMaintenance)
        ingressMaintenance = admittedWork
          .run(() => loopIngress.maintain())
          .catch(swallowAs("Loop ingress maintenance", undefined))
          .finally(() => {
            ingressMaintenance = undefined;
          });
      await Promise.all([sweepAsks(now), loopFire.sweepStale(now)]);
    },
  });
  const suggestedActivities = createSuggestedActivityService({
    store: suggestedActivityProfiles,
    sessions,
    crons,
    scheduler,
    enabled: config.suggestedActivitiesEnabled === true,
    ...(config.suggestedActivitiesContext ? { context: config.suggestedActivitiesContext } : {}),
  });
  const todos = createTodoService({ store: artifactMap<TodoProfile>("todo_profiles"), sessions, crons, scheduler });
  cronChanged.notify = (id) => scheduler.notifyChanged(id);
  orchestratorDeps.control = createControlService(app, scheduler);
  orchestratorDeps.validateScheduledRuntime = async (scope, choice, purpose) =>
    availableRuntimeError({ deps: runtimeDeps }, scope, choice, purpose, await personalAuthorization());
  orchestratorDeps.runtime = createRuntimeService(runtimeDeps, app);
  const monitorPoller = processHost
    ? createMonitorPoller({
        admittedWork,
        monitors,
        ...processHost,
        ...triggerDeps,
        leaderLease,
        onProcessExit: finishCredentials,
        heartbeatMs: config.monitorHeartbeatMs,
        sandboxResources,
        ...(swarms ? { swarms } : {}),
      })
    : null;
  const skillSyncEngine = createSkillSyncEngine({
    packs: skillPacks,
    fetcher: skillFetcher,
    reconcile: (id) => app.syncSkillPack(id),
    leaderLease,
  });
  const connectionWake = createConnectionWake(triggerDeps);
  const webhookReceiver = createWebhookReceiver({
    webhooks,
    ...triggerDeps,
    advisoryLock,
    admittedWork,
  });
  const webhookRedriveSweeper = createSweeper(
    () => advisoryLock.tryWithLock("webhook-redrive-sweep", () => webhookReceiver.redriveHandedOff()),
    60_000,
    { label: "webhook-redrive" },
  );
  const deploymentKey = config.backgroundDeploymentId ?? config.buildSha;
  const instanceRegistry: InstanceRegistry =
    deploymentKey && config.backgroundWorkEnabled
      ? createPostgresInstanceRegistry(pgArtifactMap.pool, {
          instanceId: randomUUID(),
          deploymentKey,
          startedAt: Date.now(),
        })
      : createNoopInstanceRegistry();
  const drain: DrainController = createDrainController({ registry: instanceRegistry });
  const canClaimRuns = () => drain.canClaim() && (overrides.canClaimRuns?.() ?? true);
  const worker = createWorker({
    admittedWork,
    runs,
    orchestrator,
    leaseTtlMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    errors,
    slots: config.workers,
    pollMs: 250,
    canClaim: canClaimRuns,
  });
  const preemption = createRunPreemption({ runs, worker, canClaim: canClaimRuns });
  const preemptionSweeper = createSweeper(() => preemption.sweep(), 1_000, { label: "run-preemption" });
  const processReaper: ProcessReaper | null = processHost
    ? createProcessReaper(processHost.processes, {
        intervalMs: config.processReaperIntervalMs,
        kill: createReaperKillHook(processHost.sandbox, { onExit: finishCredentials }),
        claimOwed: () => claimBarredBotJobs({ processes: processHost.processes, resources: sandboxResources, swarms }),
        afterSweep: createJobComputerSweep({
          ...processHost,
          resources: sandboxResources,
          finish: finishCredentials,
          onError: (error, scopeId) =>
            recordAmbientError(
              {
                category: "process_session",
                code: "job_computer_retire_failed",
                message: errMessage(error),
                scopeLabel: scopeId,
              },
              error,
            ),
        }),
        leaderLease,
      })
    : null;
  const warmJobs =
    processHost &&
    Number.isFinite(soonestWarmMs) &&
    createJobWarmSweep({
      ...processHost,
      claimTenants: sandboxRecords.claimTenants,
      resources: sandboxResources,
      warmEveryMs,
    });
  const jobWarmSweeper = warmJobs
    ? createSweeper(
        () => leaderLease.hold("processes:warm", warmJobs),
        Math.min(config.processReaperIntervalMs, soonestWarmMs / 2),
        {
          label: "background-jobs-warm",
        },
      )
    : null;
  const MONITOR_RETENTION_SWEEP_MS = 24 * 60 * 60_000;
  const LLM_CAPTURE_SWEEP_MS = 5 * 60_000;
  const LLM_CAPTURE_SWEEP_BUDGET_MS = 30_000;
  const spendSweeper = sessions.refreshSpendRollup
    ? createSweeper(() => leaderLease.hold("spend:refresh", () => sessions.refreshSpendRollup!()), 5 * 60_000, {
        label: "spend-refresh",
        immediate: true,
      })
    : null;
  const ephemeralSessionSweeper = createSweeper(
    () =>
      leaderLease.hold("ephemeral-sessions:retention", async () => {
        const purged = await app.purgeExpiredEphemeralSessions(Date.now() - EPHEMERAL_SESSION_TTL_MS, {
          deadline: Date.now() + LLM_CAPTURE_SWEEP_BUDGET_MS,
        });
        if (purged) console.log(`[ephemeral] purged ${purged} expired ephemeral session(s)`);
      }),
    LLM_CAPTURE_SWEEP_MS,
    { label: "ephemeral-session-retention" },
  );
  const llmCaptureSweeper = sessions.purgeLlmCaptures
    ? createSweeper(
        () =>
          leaderLease.hold("llm-capture:retention", async (lost) => {
            let leaseLost = false;
            void lost.then(() => (leaseLost = true));
            const purged = await sessions.purgeLlmCaptures!(Date.now() - LLM_CAPTURE_RETENTION_MS, {
              deadline: Date.now() + LLM_CAPTURE_SWEEP_BUDGET_MS,
              stop: () => leaseLost,
            });
            if (purged) console.log(`[llm-capture] purged ${purged} prompt envelope(s) past retention`);
          }),
        LLM_CAPTURE_SWEEP_MS,
        { label: "llm-capture-retention" },
      )
    : null;
  const personaOwnerSweeper = createSweeper(
    () =>
      leaderLease.hold("personas:owner-handover", async () => {
        const handOver = async (tenant?: Tenant) => {
          await identity.refresh(true);
          await personaHandover.adoptOrphans();
          if (tenant) await personas.fillMissingIcons(tenant);
        };
        const claim = personaStore.claimTenants;
        if (bootTenant() !== undefined || !tenancyBooted() || !claim)
          await inBootTenant(bootTenant(), (tenant) => handOver(tenant));
        else
          await claimThenBind(
            () => claim(),
            (_id, tenant) => handOver(tenant),
          );
      }),
    5 * 60_000,
    { label: "persona-owner-handover" },
  );
  const monitorRetentionSweeper = createSweeper(
    () => leaderLease.hold("monitor:retention:sweep", () => monitors.deleteDefunct(Date.now())),
    MONITOR_RETENTION_SWEEP_MS,
    { label: "monitor-retention", immediate: true },
  );
  const deployIdleTtlMs = deployProvider.profile.managedScaleToZero ? undefined : config.deployIdleTtlMs;
  const BLOB_TTL_MS = 6 * 60 * 60_000;
  const composioReturns = artifactMap<ComposioReturn>("composio_returns");
  const composioReturnSweeper = createSweeper(
    () => claimThenBind(composioReturns.claimTenants, () => composioReturns.deleteBefore("expiresAt", Date.now() + 1)),
    30 * 60_000,
    { label: "Composio consent returns", immediate: true },
  );
  const approvalExpirySweeper = createSweeper(
    () =>
      claimThenBind(approvals.claimTenants, (_id, tenant) =>
        expireStaleApprovals(
          {
            approvals,
            sessions,
            runs: { enqueue: runs.enqueue, announce: announceQueued },
            audit: auditLog,
            deliveries,
            wake: expiredApprovalWake,
          },
          tenant,
          orgScope,
        ),
      ),
    60_000,
    { label: "approval expiry", immediate: true },
  );
  const blobSweeper = createSweeper(() => blobTransfer.sweep(BLOB_TTL_MS), 30 * 60_000);
  const fileEditBlobSweeper = createSweeper(() => files.reclaimBlobs?.(), 60_000, { label: "file edit blobs" });
  const BLOB_TRANSFER_EXPIRY_DAYS = 1;
  void blobTransfer
    .ensureExpiry?.(BLOB_TRANSFER_EXPIRY_DAYS)
    .catch((e) =>
      console.error("[blob-transfer] S3 lifecycle expiry install failed (sweep remains the fallback):", errMessage(e)),
    );
  const idleSweeper =
    deployIdleTtlMs && deployIdleTtlMs > 0
      ? createSweeper(() => app.reapIdleApps(deployIdleTtlMs), Math.max(5_000, Math.floor(deployIdleTtlMs / 4)))
      : null;
  const DEPLOY_MAINTENANCE_INTERVAL_MS = 5 * 60_000;
  const deployMaintenanceSweeper = createSweeper(() => app.maintainApps(), DEPLOY_MAINTENANCE_INTERVAL_MS);
  const liveEditPublishSweeper = createSweeper(() => app.publishDueLiveEdits(), 10_000);
  const PASSIVE_CAPTURE_SWEEP_MS = 30_000;
  const passiveChannelCapture = passiveMemoryEnabled
    ? createPassiveChannelCapture({
        agent,
        memory,
        surfaceCache,
        directory,
        leaderLease,
        quietMs: config.memoryCaptureQuietMs,
        onError: (e, scope) =>
          recordAmbientError(
            {
              category: "memory",
              code: "passive_capture_failed",
              message: errMessage(e),
              scopeLabel: scope ?? orgScope,
            },
            e,
          ),
      })
    : null;
  const passiveChannelCaptureIntervalMs =
    config.memoryCaptureQuietMs > 0
      ? Math.max(1_000, Math.min(PASSIVE_CAPTURE_SWEEP_MS, config.memoryCaptureQuietMs))
      : PASSIVE_CAPTURE_SWEEP_MS;
  const passiveChannelCaptureSweeper = passiveChannelCapture
    ? createSweeper(() => passiveChannelCapture.tick(), passiveChannelCaptureIntervalMs, {
        label: "passive-channel-memory",
      })
    : null;
  const deepIdleMachineMs = config.deepIdleMachineMs;
  const devIdleMachineMs = config.devIdleMachineMs;
  const SANDBOX_MAINTENANCE_INTERVAL_MS = 5 * 60_000;
  const deepIdleSweeper = sandbox.reapDeepIdle
    ? createSweeper(
        () =>
          leaderLease.hold("sandbox:deep-idle-reaper", () =>
            sandbox.reapDeepIdle!(deepIdleMachineMs, devIdleMachineMs),
          ),
        SANDBOX_MAINTENANCE_INTERVAL_MS,
        { immediate: true },
      )
    : null;
  let backgroundRunning = false;
  let backgroundStopping: Promise<void> | null = null;
  let backgroundClaimsStopping: Promise<void> = Promise.resolve();
  let monitorDrained: Promise<void> = Promise.resolve();
  let backgroundGeneration = 0;
  const periodicWorkers = [
    reaper,
    processReaper,
    jobWarmSweeper,
    monitorRetentionSweeper,
    personaOwnerSweeper,
    spendSweeper,
    ephemeralSessionSweeper,
    llmCaptureSweeper,
    semanticMemory,
    passiveChannelCaptureSweeper,
    blobSweeper,
    composioReturnSweeper,
    sessionArchiveSweeper,
    approvalExpirySweeper,
    fileUploads,
    fileEditBlobSweeper,
    idleSweeper,
    deployMaintenanceSweeper,
    liveEditPublishSweeper,
    deepIdleSweeper,
    wakeSweep,
    swarms,
    orphanedSignalSweeper,
    sessionReturnSweeper,
    runResultSweeper,
    webhookRedriveSweeper,
    approvalDeliverySweeper,
    webTranscriptSweeper,
    heldPushSweeper,
    harnessWakeSweeper,
    partner?.relay,
    ando.relay,
    teamsRuntime.relay,
    discord,
  ];
  function startBackground(): void {
    if (backgroundRunning) return;
    backgroundRunning = true;
    admittedWork.resume();
    const generation = ++backgroundGeneration;
    worker.start();
    preemptionSweeper.start();
    const startPeriodic = () => {
      if (!backgroundRunning || generation !== backgroundGeneration) return;
      for (const periodic of periodicWorkers) periodic?.start();
      monitorPoller?.start(config.monitorPollMs);
      void monitorDrained
        .then(() => {
          if (backgroundRunning && generation === backgroundGeneration) monitorPoller?.start(config.monitorPollMs);
        })
        .catch(swallowAs("wiring: monitor resume failed", undefined));
      if (config.skillSyncPollMs > 0) skillSyncEngine.start(config.skillSyncPollMs);
    };
    if (backgroundStopping)
      void backgroundClaimsStopping.then(startPeriodic).catch(swallowAs("wiring: periodic resume failed", undefined));
    else startPeriodic();
  }
  function stopBackground(): Promise<void> {
    admittedWork.pause();
    backgroundRunning = false;
    const previous = backgroundStopping;
    backgroundGeneration++;
    const monitorStopping = monitorPoller?.stop();
    monitorDrained = monitorStopping ?? Promise.resolve();
    const stopping = [
      ...periodicWorkers.map((periodic) => periodic?.stop()),
      passiveChannelCapture?.stop(),
      skillSyncEngine.stop(),
      preemptionSweeper.stop(),
      worker.stopClaims(),
    ];
    backgroundClaimsStopping = Promise.all(stopping).then(() => {});
    const draining = Promise.all([previous, backgroundClaimsStopping, monitorStopping])
      .then(() => {})
      .finally(() => {
        if (backgroundStopping === draining) backgroundStopping = null;
      });
    backgroundStopping = draining;
    return draining;
  }
  let releasing: Promise<void> | null = null;
  function releaseInFlightRuns(fatal = false): Promise<void> {
    turnWaitShutdown.abort();
    releasing ??= Promise.all([
      withTimeout(() => admittedWork.drained(), SHUTDOWN_RELEASE_MS, "synchronous turn wait release").catch(
        swallowAs("wiring: synchronous turn wait release failed", undefined),
      ),
      worker.releaseInFlight(fatal),
    ]).then(() => {});
    return releasing;
  }
  const runtime: Runtime = {
    start(services = { resume() {}, standDown: async () => {} }) {
      if (turnWaitShutdown.signal.aborted) turnWaitShutdown = new AbortController();
      releasing = null;
      stopLayerWatch ??= layerChanges.subscribe(refreshDeploymentLayer, { onResync: refreshDeploymentLayer });
      flyTunnel?.monitor();
      renderBasePreparing = new AbortController();
      for (const base of [renderBase, ...renderChosenBases.values()])
        void base
          ?.prepare(renderBasePreparing.signal)
          .catch(reportFailureAs("render-base: prepare the golden snapshot", undefined));
      if (!config.backgroundWorkEnabled) return;
      startBackground();
      drain.start(services);
    },
    releaseInFlightRuns,
    async stop(opts) {
      stopTenantLoad();
      stopSettingsLoad();
      stopLayerWatch?.();
      stopLayerWatch = null;
      renderBasePreparing?.abort();
      const draining = drain.stop();
      await stopBackground();
      await Promise.all([
        withTimeout(() => admittedWork.drained(), config.shutdownDrainMs, "admitted work drain").catch(
          swallowAs("wiring: admitted work drain failed", undefined),
        ),
        worker.stop(config.shutdownDrainMs),
      ]).catch(swallowAs("wiring: worker drain failed", undefined));
      await releaseInFlightRuns(opts?.fatal);
      await draining;
      await opts?.beforeClose?.();
      stopStreamSync();
      await Promise.all(
        [
          runs.close?.(),
          runSignals.close?.(),
          sessionStateBus.close?.(),
          ledgerEventBus.close?.(),
          runActivity.close?.(),
          runStreamEvents.close?.(),
          layerChanges.close?.(),
        ].map((closing) => closing?.catch(reportFailureAs("shutdown: close event stores", undefined))),
      );
      await agent.close?.();
      await semanticMemory.close();
      await flyTunnel?.stop();
      await errors.flush();
    },
  };
  return {
    ...appDeps,
    auditResourcePage: auditLog.resourcePage,
    ...coreSettings(config, sandbox, drain),
    inProcessApi,
    personalTokens: createPersonalTokenStore(pgArtifactMap.pool),
    baseModelDefault: configuredModel(config) ?? fallback.modelId,
    app,
    checkReadiness: async (signal) => {
      await pgArtifactMap.pool.q("SELECT 1", [], { signal });
      if (boundTenant()) await configStore.hydrate?.();
    },
    deploymentLayerStore,
    brokeredTools,
    deploymentLayerReady,
    sessionSyscalls,
    runtime,
    connectorTokens,
    slackInstallation,
    resolveClient,
    consentLinks,
    oauthFlows,
    secretDrops,
    autoPilotReviews,
    mergeQuestions: createMergeQuestionStore(pgArtifactMap.pool),
    autoPilotAsk: autoPilot.ask,
    idempotency,
    modelGatewayTransport: gatewayTransport,
    modelRoutes,
    budget,
    modelVerifier,
    memoryRegistry,
    scheduler,
    loops,
    webhookReceiver,
    connectionWake,
    ...(partner && config.genericChat
      ? { genericChatEvents: signedGenericChatHandler(config.genericChat.secret, partner.inbound.dispatch) }
      : {}),
    discordTenantAdmin: discord.admin,
    andoEvents: andoInbound.handle,
    teamsActivities: teamsInbound.handle,
    loopIngress,
    watchers,
    harness,
    ...(sessionArchives ? { sessionArchives } : {}),
    gmailPubSub: config.gmailPubSub,
    composioWebhookSecret: config.composioWebhookSecret,
    credentialUsage,
    egressAudit,
    principalLinks,
    slackAccounts: artifactMap<SlackAccountLink>("slack_accounts"),
    appPins: artifactMap<AppPinsDoc>("app_pins"),
    composioReturns,
    memory,
    keychain,
    serviceCreds,
    keychainApprovals,
    fireAskResolution: askResolution,
    fireDropResolution: dropResolution,
    sandboxResources,
    blobTransfer,
    fileUploads,
    featureFlags,
    decisions,
    replayDedupe,
    invitationReceipts: createInvitationReceipts(pgArtifactMap.pool),
    selfServe,
    brokerSessions,
    appPageViews,
    browserSessionStore,
    ...(config.suggestedActivitiesEnabled && config.backgroundWorkEnabled ? { suggestedActivities } : {}),
    ...(config.backgroundWorkEnabled ? { todos } : {}),
    drain,
    uiState,
    ...(apns ? { apns } : {}),
    sessionShares: artifactMap<SessionShare>("session_shares"),
    sessionShareBytes: durableBytes("session-shares/", "session-shares"),
    slackCore,
  };
}
