import type { AutoPilotTurn } from "../../auto-pilot/service.ts";
import type { PersonaService } from "../../personas/persona-service.ts";
import type { UiStateStore } from "../../surfaces/ui-state.ts";
import type { AdmittedWork } from "../../util/admitted-work.ts";
import type { TraceCarrier } from "../../../plugins/chassis/src/error-reporting.ts";
import type { GoalCreateInput } from "../../agent/goal.ts";
import type { RunStop, TurnPark } from "../../runs/run-store.ts";
import type { ExternalSlackPolicies } from "../../resolution/external-slack.ts";
import type { RuntimeService } from "../../agent/runtime-types.ts";
import type { SandboxResources } from "../../sandbox/sandbox-resources.ts";
import type { AdvisoryLock } from "../../persistence/advisory-lock.ts";
import type { AwsRoleBroker } from "../../auth/aws-role-broker.ts";
import type {
  CommandApprovalGrant,
  Conversation,
  Principal,
  PendingApprovalRecord,
  TurnRequestFields,
  TurnResult,
  ScopeId,
  WatchBinding,
} from "../../types.ts";
import type { SurfaceClient } from "../../../plugins/chassis/src/client-surface.ts";
import type { SurfaceContextQuery, SurfaceContextResult } from "../../reach/reach.ts";
import type { TurnOrigin } from "../turn-origin.ts";
import type { IdentityService } from "../../identity/identity-service.ts";
import type { UserStore } from "../../identity/user-store.ts";
import type { ResolutionService } from "../../resolution/resolution-service.ts";
import type { ModelAccount, OrgBranding, ScopedConfigStore } from "../../resolution/config-store.ts";
import type { UserModelCredentialStore } from "../../model/user-model-credential-store.ts";
import type { IsCurrentSharedScopeMember, ManagedGroupDirectory } from "../../resolution/scope-membership.ts";
import type { DirectoryStore } from "../../directory/directory-store.ts";
import type { EnvironmentStore } from "../../environments/environment-store.ts";
import type { SessionStore } from "../../sessions/session-store.ts";
import type { SessionStateBus } from "../../runs/session-state-bus.ts";
import type { SessionSyscallsFactory } from "../../sessions/session-syscalls.ts";
import type { DeliveryStore } from "../../delivery/delivery-store.ts";
import type { Sandbox } from "../../sandbox/sandbox.ts";
import type { ProcessRegistry } from "../../processes/process-registry.ts";
import type { HarnessSessions } from "../../harness/harness-sessions.ts";
import type { MonitorStore } from "../../monitors/monitor-store.ts";
import type { CronStore } from "../../cron/cron-store.ts";
import type { WebhookStore } from "../../webhooks/webhook-store.ts";
import type {
  ConnectorTokenStore,
  Keychain,
  ServiceCredentialStore,
  turnScopeGrants,
} from "../../credentials/keychain.ts";
import type { FeatureFlagStore } from "../../feature-flags.ts";
import type { TeamStore } from "../../teams/teams.ts";
import type { CredentialUsageSink } from "../../admin/credential-usage-sink.ts";
import type { AuditLog } from "../../audit/audit-log.ts";
import type { SecurityScreener } from "../../security/security-screener.ts";
import type { BudgetTracker } from "../../ratelimit/budget.ts";
import type { ControlService } from "../../api/control-service.ts";
import type { Agent, RuntimeChoice, SessionRoute } from "../../agent/agent.ts";
import type { AdminService } from "../../admin/admin-service.ts";
import type { ErrorLog } from "../../admin/error-log.ts";
import type { RunSignalStore } from "../../runs/run-signal-store.ts";
import type { TurnStream } from "../../runs/turn-stream.ts";
import type { RunActivityStore } from "../../runs/run-activity-store.ts";
import type { RunStore } from "../../runs/run-store.ts";
import type { MemoryService } from "../../memory/memory-service.ts";
import type { McpToolService } from "../../mcp/mcp-tool-service.ts";
import type { MemoryStrategy } from "../../memory/strategy.ts";
import type { MemoryPolicy } from "../../memory/policy.ts";
import type { DurableMap } from "../../persistence/durable-map.ts";
import type { PromptSnapshot } from "./prompt-snapshot.ts";
import type { BlobTransferStore } from "../../persistence/blob-transfer.ts";
import type { SkillStore } from "../../skills/skill-store.ts";
import type { OAuthClientResolver } from "../../connectors/oauth.ts";
import type { SkillBundleStore } from "../../skills/skill-bundle-store.ts";
import type { BrokeredLayerTool, DeploymentLayerRuntime } from "../../deployment/load-layer.ts";
import type { FileArtifactStore } from "../../files/file-artifact-store.ts";
import type { ToolOutputStore } from "../../sessions/tool-output.ts";
import type { DeployService } from "../../deploy/deploy-service.ts";
import type { AclStore } from "../../acl/acl-store.ts";
import type { SwarmService, SwarmTurn } from "../../swarms/swarm-service.ts";
import type { ChannelPolicyStore } from "../../surface-cache/channel-policy-store.ts";
import type { SurfaceCache } from "../../surface-cache/types.ts";
import type { SurfaceRegistry } from "../../surfaces/registry.ts";
import type { Tenant } from "../../tenants/context.ts";
import type { InProcessApi } from "../../tools/self-api.ts";

export type OrchestratorInput = OrchestratorInputFields & SurfaceClient;

interface OrchestratorInputFields extends Omit<
  TurnRequestFields,
  "actor" | "conversation" | "spawned" | "async" | "modelAccount" | "midTurn" | "surfaceBriefing"
> {
  modelAccount?: ModelAccount;
  actor: Principal;
  conversation: Conversation;
  origin: TurnOrigin;
  runId?: string;
  attempt?: number;
  resumeCause?: RunStop;
  runLeaseToken?: string;

  runStartedAt?: number;
  finalAttempt?: boolean;
  cancel?: AbortSignal;
  shutdown?: AbortSignal;
  park?: TurnPark;
  sessionParticipantIds?: readonly string[];
  swarm?: SwarmTurn;
  swarmGoal?: GoalCreateInput & { assignedAt: number };
  trace?: TraceCarrier;
}

export interface OrchestratorDeps {
  admitWatch?: (
    tenant: Tenant,
    owner: string,
    scope: ScopeId,
    binding: WatchBinding,
    grants: Awaited<ReturnType<typeof turnScopeGrants>>,
  ) => Promise<boolean>;
  admittedWork: AdmittedWork;
  externalSlackPolicies?: ExternalSlackPolicies;
  swarms?: SwarmService;
  refreshModels: () => Promise<void>;
  identity: IdentityService;
  users: Pick<UserStore, "record" | "markApps">;
  resolution: ResolutionService;
  config: ScopedConfigStore;
  defaultTurnWallClockMs: number;
  userModelCredentials?: UserModelCredentialStore;
  ownModelProviders?: () => Promise<ReadonlySet<string>>;
  brandingDefault?: OrgBranding;
  surfaces: SurfaceRegistry;
  resolveSessionRuntime: (route: SessionRoute) => Promise<RuntimeChoice>;
  sessions: SessionStore;
  sessionStateBus: SessionStateBus;
  uiState: UiStateStore;
  sessionSyscalls: SessionSyscallsFactory;
  files: FileArtifactStore;
  toolOutput: ToolOutputStore;
  autoPilot: Pick<AutoPilotTurn, "store" | "ask">;
  sandbox: Sandbox;
  sandboxResources?: SandboxResources;
  advisoryLock: AdvisoryLock;
  auditLog: AuditLog;
  budget?: BudgetTracker;
  execTimeoutMs: number;
  execTimeoutCeilingMs: number;
  approvalSummaryTimeoutMs: number;
  securityScreenTimeoutMs?: number;
  securityScreener?: SecurityScreener;
  backgroundJobTtlMs: number;
  sandboxCapabilityTtlMs?: number;
  backgroundJobTtlMaxMs: number;
  agent: Agent;
  signingSecret?: string;
  capabilitySecret?: string;
  capabilityTokenCompression?: boolean;
  apiBaseUrl?: string;
  inProcessApi?: InProcessApi;
  publicWebUrl?: string;
  chatWebUrl?: string;
  webhookPublicUrl?: string;
  deploy: DeployService;
  acl: AclStore;
  admin?: AdminService;
  memory: MemoryService;
  mcp: McpToolService;
  memoryPolicy?: MemoryPolicy;
  memoryStrategy?: MemoryStrategy;
  skills?: SkillStore;
  skillBundles?: SkillBundleStore;
  skillsReady: () => Promise<void>;
  /** True once a newer build is live and this one is only finishing its in-flight turns. */
  supersededBuild?: () => boolean;
  approvals: DurableMap<PendingApprovalRecord> & {
    putTurn(records: Map<string, PendingApprovalRecord>): Promise<void>;
  };
  approvalGrants: DurableMap<CommandApprovalGrant>;
  promptSnapshots: DurableMap<PromptSnapshot>;
  errors: ErrorLog;
  signals: RunSignalStore;
  turnStream: TurnStream;
  runActivity: RunActivityStore;
  runs: RunStore;
  blobTransfer: BlobTransferStore;
  processes?: ProcessRegistry;
  harness?: Pick<HarnessSessions, "list">;
  monitors?: MonitorStore;
  crons?: CronStore;
  notebookOnlyMemory?: (threadRef: string) => Promise<boolean>;
  webhooks?: WebhookStore;
  control?: ControlService;
  runtime?: RuntimeService;
  validateScheduledRuntime?: (
    scope: ScopeId,
    choice: import("../../agent/agent.ts").RuntimeChoice,
    purpose?: import("../../resolution/config-store.ts").TurnRuntimePurpose,
  ) => Promise<string | null>;
  connectorTokens?: ConnectorTokenStore;
  resolveConnectorClient?: OAuthClientResolver;
  featureFlags?: FeatureFlagStore;
  teams?: TeamStore;
  credentialUsage?: CredentialUsageSink;
  keychain?: Keychain;
  serviceCreds?: ServiceCredentialStore;
  deliveries: DeliveryStore;
  directory: DirectoryStore;
  personas?: Pick<PersonaService, "forTurn" | "startOnDefaultModel" | "adopt" | "summaries">;
  isCurrentSharedScopeMember?: IsCurrentSharedScopeMember;
  currentScopeMembers?: import("../../resolution/scope-membership.ts").CurrentScopeMembers;
  managedGroups?: Pick<ManagedGroupDirectory, "recognizes" | "members" | "membership" | "roster" | "withVersion">;
  environments?: EnvironmentStore;
  layerBrokerFor?: (tool: BrokeredLayerTool) => AwsRoleBroker | undefined;
  brokeredTools?: readonly BrokeredLayerTool[];
  deploymentLayer: DeploymentLayerRuntime;
  surfaceContext?: SurfaceContextPuller;
  surfaceCache?: SurfaceCache;
  channelPolicy?: ChannelPolicyStore;
  replyCheck?: import("../../decisions/hooks.ts").ReplyCheckFactory;
  decide?: ReturnType<typeof import("../../decisions/hooks.ts").createDecisionHooks>;
  steer?: ReturnType<typeof import("../../decisions/steer.ts").createSteering>;
  surfaceDebugFooter?: boolean;
}

export interface SurfaceContextPuller {
  pull(source: string, query: SurfaceContextQuery): Promise<SurfaceContextResult | null>;
  searchLive?(source: string, query: SurfaceContextQuery): Promise<SurfaceContextResult | null>;
}

export interface Orchestrator {
  handleTurn(input: OrchestratorInput): Promise<TurnResult>;
  screenSecuritySteer(input: {
    tenant: Tenant;
    payload: string;
    actor: Principal;
    conversation: Conversation;
    sessionId?: string;
    verifiedSwarm?: boolean;
  }): Promise<"allow" | "block" | "unscreened">;
  regenerateTitle(sessionId: string, principalId: string): Promise<{ title: string | null } | null>;
  suggestNextPrompt(tenant: Tenant, sessionId: string, principalId: string): Promise<NextPromptSuggestion | null>;
}

interface NextPromptSuggestion {
  suggestion: string | null;
}
