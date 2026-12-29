import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { SlackCoreClient } from "../src/slack/index.ts";
import type { Run } from "../src/runs/run-store.ts";
import type { DeliveryLane } from "../src/slack/delivery-jobs.ts";
import { runResultDelivery } from "../src/delivery/run-result-delivery.ts";
import type { TurnResult } from "../src/types.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope } from "../src/types.ts";
import { settle } from "./support/settle.ts";

type Handler = (args: any) => Promise<void>;

class FakeSocketModeClient {
  on(): void {}
  async start(): Promise<void> {}
  async disconnect(): Promise<void> {}
}

class FakeSlackClient {
  readonly posts: any[] = [];
  readonly ephemerals: any[] = [];
  readonly updates: any[] = [];
  readonly deletes: any[] = [];
  readonly reactionsAdded: any[] = [];
  readonly reactionsRemoved: any[] = [];
  readonly usersById = new Map<string, any>();
  readonly channelsById = new Map<string, any>();
  readonly membersByChannel = new Map<string, string[]>();
  readonly messagesByChannel = new Map<string, any[]>();
  readonly membershipFailures = new Set<string>();
  readonly membershipListings = new Map<string, number>();
  readonly botsById = new Map<string, any>();
  membershipDelayMs = 0;
  activeMembershipListings = 0;
  maxActiveMembershipListings = 0;
  firstMembershipListingStartedAt: number | undefined;
  groupListings = 0;
  failGroupListing = false;
  private postSequence = 0;

  readonly auth = {
    test: async () => ({
      team_id: "T1",
      user_id: "UBOT",
      bot_id: "BBOT",
      user: "qmbot",
      team: "Acme",
      url: "https://acme.slack.com/",
    }),
  };
  readonly emoji = { list: async () => ({ emoji: {} }) };
  readonly users = {
    info: async ({ user }: { user: string }) => ({ user: this.usersById.get(user) }),
    lookupByEmail: async ({ email }: { email: string }) => ({
      user: [...this.usersById.values()].find((u) => u.profile?.email === email),
    }),
  };
  readonly conversations = {
    info: async ({ channel }: { channel: string }) => ({ channel: this.channelsById.get(channel) }),
    replies: async ({ channel, ts }: { channel: string; ts: string }) => ({
      messages: (this.messagesByChannel.get(channel) ?? []).filter((m) => m.ts === ts || m.thread_ts === ts),
      has_more: false,
    }),
    history: async ({ channel, latest }: { channel: string; latest?: string }) => ({
      messages: (this.messagesByChannel.get(channel) ?? []).filter((m) => !latest || m.ts === latest),
      has_more: false,
    }),
    open: async () => ({ channel: { id: "DOPEN" } }),
    setTopic: async ({ channel, topic }: { channel: string; topic: string }) => {
      this.topics.push({ channel, topic });
      const existing = this.channelsById.get(channel) ?? { id: channel };
      this.channelsById.set(channel, { ...existing, topic: { value: topic, creator: "UBOT" } });
      return { ok: true };
    },
  };
  readonly topics: { channel: string; topic: string }[] = [];
  readonly pinnedByChannel = new Map<string, { ts: string; user: string; text: string }[]>();
  readonly pins = {
    list: async ({ channel }: { channel: string }) => ({
      items: (this.pinnedByChannel.get(channel) ?? []).map((message) => ({ message })),
    }),
    add: async ({ channel, timestamp }: { channel: string; timestamp: string }) => {
      const lastPost = this.posts.filter((p) => p.channel === channel).at(-1);
      const pinned = this.pinnedByChannel.get(channel) ?? [];
      pinned.push({ ts: timestamp, user: "UBOT", text: lastPost?.text ?? "" });
      this.pinnedByChannel.set(channel, pinned);
      return { ok: true };
    },
    remove: async ({ channel, timestamp }: { channel: string; timestamp: string }) => {
      this.pinnedByChannel.set(
        channel,
        (this.pinnedByChannel.get(channel) ?? []).filter((m) => m.ts !== timestamp),
      );
      return { ok: true };
    },
  };
  readonly chat = {
    postMessage: async (body: any) => {
      this.posts.push(body);
      return { ok: true, ts: `posted-${++this.postSequence}` };
    },
    postEphemeral: async (body: any) => {
      this.ephemerals.push(body);
      return { ok: true, message_ts: `ephemeral-${this.ephemerals.length}` };
    },
    update: async (body: any) => {
      this.updates.push(body);
      return { ok: true, ts: body.ts };
    },
    delete: async (body: any) => {
      this.deletes.push(body);
      return { ok: true };
    },
  };
  readonly reactions = {
    add: async (body: any) => {
      this.reactionsAdded.push(body);
      return { ok: true };
    },
    remove: async (body: any) => {
      this.reactionsRemoved.push(body);
      return { ok: true };
    },
    get: async () => ({}),
  };
  readonly filesById = new Map<string, any>();
  readonly fileInfoCalls: string[] = [];
  readonly files = {
    uploadV2: async () => ({ ok: true }),
    info: async ({ file }: { file: string }) => {
      this.fileInfoCalls.push(file);
      return { file: this.filesById.get(file) ?? {} };
    },
  };
  readonly bots = { info: async ({ bot }: { bot: string }) => ({ bot: this.botsById.get(bot) }) };

  async *paginate(method: string, args: any): AsyncGenerator<any> {
    if (method === "users.list") {
      yield { members: [...this.usersById.values()] };
      return;
    }
    if (method === "conversations.list") {
      const types = String(args.types ?? "");
      if (types === "mpim") {
        this.groupListings++;
        if (this.failGroupListing) throw new Error("missing mpim:read");
      }
      yield {
        channels: [...this.channelsById.values()].filter((c) => (types === "mpim" ? c.is_mpim : !c.is_mpim)),
      };
      return;
    }
    if (method === "conversations.members") {
      this.firstMembershipListingStartedAt ??= Date.now();
      this.membershipListings.set(args.channel, (this.membershipListings.get(args.channel) ?? 0) + 1);
      this.activeMembershipListings++;
      this.maxActiveMembershipListings = Math.max(this.maxActiveMembershipListings, this.activeMembershipListings);
      try {
        if (this.membershipDelayMs) await new Promise((resolve) => setTimeout(resolve, this.membershipDelayMs));
        if (this.membershipFailures.has(args.channel)) throw new Error("missing conversations:read");
        yield { members: this.membersByChannel.get(args.channel) ?? [] };
      } finally {
        this.activeMembershipListings--;
      }
      return;
    }
    throw new Error(`unexpected pagination method: ${method}`);
  }
}

class FakeApp {
  static instances: FakeApp[] = [];
  readonly client = new FakeSlackClient();
  readonly receiver: any;
  readonly messageHandlers: Handler[] = [];
  readonly eventHandlers = new Map<string, Handler[]>();
  readonly actionHandlers: Array<{ pattern: RegExp | string; handler: Handler }> = [];
  started = false;

  constructor(opts: any) {
    this.receiver = opts.receiver;
    FakeApp.instances.push(this);
  }

  use(): void {}

  message(handler: Handler): void {
    this.messageHandlers.push(handler);
  }

  event(name: string, handler: Handler): void {
    this.eventHandlers.set(name, [...(this.eventHandlers.get(name) ?? []), handler]);
  }

  action(pattern: RegExp | string, handler: Handler): void {
    this.actionHandlers.push({ pattern, handler });
  }

  async init(): Promise<void> {}

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
  }

  async emitMessage(message: any, eventId = `Ev-${message.channel}-${message.ts}`, context: any = {}): Promise<void> {
    for (const handler of this.messageHandlers) {
      await withTenant(TENANT, () => handler({ message, body: { event_id: eventId }, client: this.client, context }));
    }
  }

  async emitEvent(name: string, event: any, eventId = `Ev-${name}-${event.channel}-${event.ts}`): Promise<void> {
    for (const handler of this.eventHandlers.get(name) ?? []) {
      await withTenant(TENANT, () => handler({ event, body: { event_id: eventId }, client: this.client, context: {} }));
    }
  }
}

mock.module("@slack/bolt", { defaultExport: { App: FakeApp, LogLevel: { INFO: "info" } } });
mock.module("@slack/socket-mode", { namedExports: { SocketModeClient: FakeSocketModeClient } });
mock.module("@slack/web-api", {
  namedExports: {
    ErrorCode: {},
    WebClient: class {
      get chat() {
        return FakeApp.instances.at(-1)!.client.chat;
      }
      get conversations() {
        return FakeApp.instances.at(-1)!.client.conversations;
      }
    },
  },
});

const { slackPluginConfigFromEnv, startSlackPlugin } = await import("../src/slack/index.ts");

class FakeCore implements SlackCoreClient {
  async decideAppAccess(): Promise<string> {
    throw new Error("not used");
  }
  async inboxSlackMessage(): Promise<void> {}
  invitedExternal = () => false;
  readonly turns: any[] = [];
  readonly ingests: any[][] = [];
  readonly remembered: any[][] = [];
  readonly directories: any[] = [];
  readonly ackPicks: Array<{ text: string; candidates: readonly string[] }> = [];
  externalParticipants = false;
  result: TurnResult = { status: "ok", reply: "agent reply" };
  submitError: Error | undefined;
  queuedRunId: string | undefined;
  engageRun = false;
  sessionStatus?: SlackCoreClient["sessionStatus"];
  private heldRunClaimed = false;
  readonly polled: string[] = [];
  private runGate: Promise<void> | undefined;
  private releaseRun: (() => void) | undefined;
  readonly modelChangeListeners: Array<(scope: any) => void> = [];
  readonly headerPinChangeListeners: Array<(scope: any) => void> = [];
  readonly headerPinScopes = new Set<string>();

  async externalSlackParticipants(): Promise<boolean> {
    return this.externalParticipants;
  }
  mayTrust = false;
  readonly trusted = new Set<string | undefined>();
  async outsiderAccess(_room: string, outsiders: readonly (string | undefined)[]) {
    if (this.externalParticipants || outsiders.every((key) => this.trusted.has(key))) return "allowed" as const;
    return outsiders.includes(undefined) ? ("blocked" as const) : ("askable" as const);
  }
  async mayTrustOutsiders(): Promise<boolean> {
    return this.mayTrust;
  }
  async trustOutsiders(
    _tenant: unknown,
    _actor: unknown,
    _room: string,
    outsiders: readonly (string | undefined)[],
  ): Promise<void> {
    for (const key of outsiders) this.trusted.add(key);
  }
  async ackEmojiOverride(): Promise<string[] | null> {
    return null;
  }
  readonly publishedEmojiCatalogs: Array<Record<string, string>> = [];
  async publishEmojiCatalog(emoji: Record<string, string>): Promise<void> {
    this.publishedEmojiCatalogs.push(emoji);
  }
  async surfaceHeaderFacts(): Promise<{ agentLabel?: string; modelName: string }> {
    return { agentLabel: "Assistant", modelName: "Claude Opus 4.8" };
  }
  onScopeModelChanged(listener: (scope: any) => void): void {
    this.modelChangeListeners.push(listener);
  }
  async channelHeaderPinEnabled(scope: any): Promise<boolean> {
    return this.headerPinScopes.has(String(scope));
  }
  onChannelHeaderPinChanged(listener: (scope: any) => void): void {
    this.headerPinChangeListeners.push(listener);
  }
  async stageBlob(bytes: Uint8Array): Promise<{ blobId: string; sizeBytes: number }> {
    return { blobId: "blob-1", sizeBytes: bytes.byteLength };
  }
  async readBlob(): Promise<Buffer> {
    return Buffer.alloc(0);
  }
  async readFileArtifact(): Promise<Buffer> {
    return Buffer.alloc(0);
  }
  async pickAckEmoji(text: string, candidates: readonly string[]): Promise<undefined> {
    this.ackPicks.push({ text, candidates });
    return undefined;
  }
  async recordAckPick(): Promise<void> {}
  async ingestSurfaceEvents(events: any[]): Promise<void> {
    this.ingests.push(events);
  }
  async rememberSurfaceHistory(events: any[]): Promise<void> {
    this.remembered.push(events);
  }
  async submitTurn(body: any): Promise<TurnResult> {
    this.turns.push(body);
    if (this.submitError) throw this.submitError;
    if (this.queuedRunId) {
      const steered = this.heldRunClaimed;
      this.heldRunClaimed = true;
      return { status: "queued", runId: this.queuedRunId, ...(steered ? { steered: true as const } : {}) };
    }
    return this.result;
  }
  firstBlock?: { text: string; persona?: TurnResult["persona"] };
  async waitRun(
    runId: string,
    hooks?: { onReplying?(): void; onFirstBlock?(text: string, persona?: TurnResult["persona"]): void },
  ): Promise<TurnResult | null> {
    this.polled.push(runId);
    if (this.engageRun) hooks?.onReplying?.();
    if (this.firstBlock) hooks?.onFirstBlock?.(this.firstBlock.text, this.firstBlock.persona);
    if (this.runGate) await this.runGate;
    const request = { ...this.turns[0], surface: "slack" };
    const job = runResultDelivery({ id: runId, status: "done", sessionId: "s1", request, result: this.result } as Run);
    if (job) await this.lane!({ ...job, id: "job", createdAt: Date.now(), deliveredAt: null });
    return this.result;
  }
  holdRun(runId: string): void {
    this.queuedRunId = runId;
    this.heldRunClaimed = false;
    this.runGate = new Promise<void>((resolve) => (this.releaseRun = resolve));
  }
  finishRun(result: TurnResult): void {
    this.result = result;
    this.releaseRun?.();
  }
  async ackRunDelivery(): Promise<void> {}
  async reportRunEditRef(): Promise<void> {}
  async getApproval(): Promise<null> {
    return null;
  }

  async pushDirectory(body: any): Promise<boolean> {
    this.directories.push(body);
    return true;
  }
  async registerGroupRoster(): Promise<boolean> {
    return true;
  }
  holdDirectorySync<T>(_team: string, fn: (lost: Promise<void>) => Promise<T>): Promise<T | null> {
    return fn(new Promise<void>(() => {}));
  }

  holdEnvelopeReplay<T>(_account: string, fn: (lost: Promise<void>) => Promise<T>): Promise<T | null> {
    return fn(new Promise<void>(() => {}));
  }

  async ackDelivery(): Promise<void> {}
  async failDelivery(): Promise<void> {}
  deliverySubscriptions = 0;
  lane?: DeliveryLane;
  serveDeliveries(_: string, lane: DeliveryLane): () => void {
    this.lane = lane;
    this.deliverySubscriptions++;
    return () => {};
  }
  async pendingContextRequests(): Promise<[]> {
    return [];
  }
  contextSubscriptions = 0;
  contextListener?: (r: any) => void;
  readonly fulfilled = new Map<string, any>();
  onContextRequest(listener: (r: any) => void): () => void {
    this.contextSubscriptions++;
    this.contextListener = listener;
    return () => {};
  }
  async fulfillContextRequest(id: string, outcome: any): Promise<void> {
    this.fulfilled.set(id, outcome);
  }
}

const internalUser = (id: string, name: string) => ({
  id,
  team_id: "T1",
  name: name.toLowerCase(),
  real_name: name,
  profile: { display_name: name, real_name: name, email: `${name.toLowerCase()}@example.com` },
});

const TENANT = "00000000-0000-4000-8000-000000000001";

async function fixture(
  options: {
    externalParticipants?: boolean;
    webUiPublicUrl?: string;
    identityEmail?: "0" | "1";
    extraChannels?: number;
    membershipDelayMs?: number;
    allowFrom?: string[];
    denyMessage?: string;
    coreSingleton?: boolean;
    personaApp?: string;
    externalAccess?: import("../src/slack/external-access.ts").ExternalSlackAccess;
  } = {},
) {
  const core = new FakeCore();
  core.externalParticipants = options.externalParticipants ?? false;
  const started = withTenant(TENANT, (tenant) =>
    startSlackPlugin(
      {
        botToken: "xoxb-test",
        appToken: "xapp-test",
        identityEmail: options.identityEmail ?? "0",
        ...(options.allowFrom ? { allowFrom: options.allowFrom } : {}),
        ...(options.denyMessage ? { denyMessage: options.denyMessage } : {}),
        ...(options.coreSingleton === undefined ? {} : { coreSingleton: options.coreSingleton }),
        ...(options.externalAccess ? { externalAccess: options.externalAccess } : {}),
        ...(options.webUiPublicUrl
          ? { webUiPublicUrl: options.webUiPublicUrl, chatWebUrl: options.webUiPublicUrl }
          : {}),
        ...(options.personaApp ? { accountId: `persona:${options.personaApp}`, personaId: options.personaApp } : {}),
      },
      core,
      tenant,
    ),
  );
  const app = FakeApp.instances.at(-1)!;
  app.client.membershipDelayMs = options.membershipDelayMs ?? 0;
  app.client.usersById.set("U1", internalUser("U1", "Alice"));
  app.client.usersById.set("U2", internalUser("U2", "Bob"));
  app.client.usersById.set("UX", { id: "UX", team_id: "T2", name: "mallory", profile: { display_name: "Mallory" } });
  app.client.channelsById.set("C1", { id: "C1", name: "engineering", is_member: true, is_private: false });
  app.client.channelsById.set("CX", {
    id: "CX",
    name: "shared",
    is_member: true,
    is_private: false,
    is_ext_shared: true,
  });
  app.client.channelsById.set("CPX", {
    id: "CPX",
    name: "private-shared",
    is_member: true,
    is_private: true,
    is_ext_shared: true,
  });
  app.client.membersByChannel.set("C1", ["U1", "U2", "UBOT"]);
  app.client.membersByChannel.set("CX", ["U1", "UX", "UBOT"]);
  app.client.membersByChannel.set("CPX", ["U1", "UX", "UBOT"]);
  for (let i = 0; i < (options.extraChannels ?? 0); i++) {
    const id = `CE${i}`;
    app.client.channelsById.set(id, { id, name: `extra-${i}`, is_member: true, is_private: false });
    app.client.membersByChannel.set(id, ["U1", "UBOT"]);
  }
  const plugin = await started;
  await new Promise((resolve) => setImmediate(resolve));
  return { app, client: app.client, core, stop: () => plugin.stop() };
}

test("config is all-or-nothing and numeric tuning fails closed", () => {
  assert.equal(slackPluginConfigFromEnv({ SLACK_BOT_TOKEN: "xoxb" }), null);
  assert.equal(slackPluginConfigFromEnv({ SLACK_APP_TOKEN: "xapp" }), null);
  const config = slackPluginConfigFromEnv({
    SLACK_BOT_TOKEN: "xoxb",
    SLACK_APP_TOKEN: "xapp",
    SLACK_USER_SNAPSHOT_TTL_MS: "-1",
    SLACK_CHANNEL_MEMBERS_TTL_MS: "NaN",
  });
  assert.deepEqual(config, { botToken: "xoxb", appToken: "xapp" });
});

test("a core failure the user is told about counts as handled; a quiet one reports failure and forgets the dedup key", async () => {
  const f = await fixture();
  try {
    const gate: string[] = [];
    const ackGate = {
      persisted: () => gate.push("persisted"),
      failed: (reason?: string) => gate.push(`failed:${typeof reason}`),
    };
    f.core.submitError = new Error("db down");
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "ask", ts: "700.1" }, "Ev-700", {
      ackGate,
    });
    assert.deepEqual(gate, [], "the error note the user saw is the outcome; nothing is left for replay");
    assert.ok(
      f.client.posts.some((m: any) => String(m.text).includes("⚠️")) ||
        f.client.ephemerals.some((m: any) => String(m.text).includes("⚠️")),
    );

    f.client.channelsById.set("G1", { id: "G1", name: "", is_member: true, is_private: true, is_mpim: true });
    f.client.membersByChannel.set("G1", ["U1", "U2", "UBOT"]);
    f.client.messagesByChannel.set("G1", [
      { channel: "G1", user: "U1", text: "kick off", ts: "300.1" },
      { channel: "G1", user: "UBOT", text: "on it", ts: "300.2", thread_ts: "300.1" },
    ]);
    const quiet = {
      channel: "G1",
      channel_type: "mpim",
      user: "U2",
      text: "also this",
      ts: "300.3",
      thread_ts: "300.1",
    };
    await f.app.emitMessage(quiet, "Ev-300", { ackGate });
    assert.deepEqual(gate, ["failed:string"], "a quiet failure keeps the staged envelope for replay");
    const turnsBefore = f.core.turns.length;
    f.core.submitError = undefined;
    f.core.queuedRunId = "R9";
    await f.app.emitMessage(quiet, "Ev-300-replay", { ackGate });
    assert.equal(f.core.turns.length, turnsBefore + 1, "the replay is not swallowed by the in-process deduper");
    assert.deepEqual(gate, ["failed:string", "persisted"]);
  } finally {
    await f.stop();
  }
});

test("a redelivery of a message still in flight on this instance is not treated as handled", async () => {
  const f = await fixture();
  try {
    const gate: string[] = [];
    const ackGate = {
      persisted: () => gate.push("persisted"),
      failed: (reason?: string) => gate.push(`failed:${reason}`),
    };
    f.core.holdRun("R1");
    const first = f.app.emitMessage(
      { channel: "D1", channel_type: "im", user: "U1", text: "slow ask", ts: "800.1" },
      "Ev-800",
    );
    await new Promise((resolve) => setImmediate(resolve));
    await f.app.emitMessage(
      { channel: "D1", channel_type: "im", user: "U1", text: "slow ask", ts: "800.1" },
      "Ev-800-again",
      {
        ackGate,
      },
    );
    assert.deepEqual(
      gate,
      ["failed:already in flight on this instance"],
      "the row stays until the live handler accepts",
    );
    assert.equal(f.core.turns.length, 1, "the in-flight turn is not run a second time");
    f.core.finishRun({ status: "ok", reply: "done" });
    await first;
  } finally {
    await f.stop();
  }
});

test("a mid-turn message that STEERS the live run does not post the reply twice", async () => {
  const f = await fixture();
  try {
    f.core.holdRun("R1");
    const first = f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "first ask", ts: "300.1" });
    await settle(() => f.core.polled.length === 1);
    const steer = f.app.emitMessage({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "and also this",
      ts: "300.2",
    });
    await settle(() => f.core.turns.length === 2);
    assert.deepEqual(f.core.polled, ["R1"], "only the handler that started the run waits on it");

    f.core.finishRun({ status: "ok", reply: "agent reply" });
    await Promise.all([first, steer]);

    assert.equal(
      f.client.posts.filter((p) => p.text === "agent reply").length,
      1,
      "the shared run's reply is posted once, by the handler that owns it",
    );
  } finally {
    await f.stop();
  }
});

test("a stop with no reply text tells only the person who stopped it, in the thread", async () => {
  const f = await fixture();
  try {
    f.core.holdRun("R5");
    const ask = { channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> long job", ts: "700.1" };
    f.client.messagesByChannel.set("C1", [ask]);
    const first = f.app.emitEvent("app_mention", ask);
    await settle(() => f.core.polled.length === 1);
    f.core.queuedRunId = undefined;
    f.core.result = { status: "silent", steered: true, stopped: true };
    const stop = {
      channel: "C1",
      channel_type: "channel",
      user: "U2",
      text: "<@UBOT> stop",
      ts: "700.2",
      thread_ts: "700.1",
    };
    f.client.messagesByChannel.set("C1", [ask, stop]);
    await f.app.emitEvent("app_mention", stop);
    f.core.finishRun({ status: "ok", reply: "", stopped: true });
    await first;

    assert.deepEqual(
      f.client.ephemerals.map((e) => ({ channel: e.channel, user: e.user, text: e.text, thread_ts: e.thread_ts })),
      [{ channel: "C1", user: "U2", text: "Stopped.", thread_ts: "700.1" }],
    );
    assert.equal(
      f.client.posts.some((p) => /Stopped\.|\(no response\)/.test(String(p.text ?? ""))),
      false,
      "nothing about the stop is posted to the thread",
    );
  } finally {
    await f.stop();
  }
});

test("only the claimed delivery posts and acknowledges a queued reply, even while the handler is live", async (t) => {
  const f = await fixture();
  t.after(f.stop);
  f.core.result = { status: "ok", reply: "Done" };
  f.core.queuedRunId = "R1";
  const ack = t.mock.method(f.core, "ackDelivery");
  const live = t.mock.method(f.core, "ackRunDelivery");
  await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "ask", ts: "500.1" });
  assert.deepEqual(
    f.client.posts.map((p) => p.text),
    ["Done"],
  );
  assert.equal(ack.mock.callCount(), 1);
  assert.equal(live.mock.callCount(), 0);
});

test("a queued run's ok reply carries the recovery delivery's marker, so a replay reuses it", async () => {
  const f = await fixture();
  try {
    f.core.holdRun("R7");
    const turn = f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "ask", ts: "600.1" });
    await settle(() => f.core.polled.length === 1);
    f.core.finishRun({ status: "ok", reply: "agent reply" });
    await turn;

    const reply = f.client.posts.find((p) => p.text === "agent reply");
    assert.deepEqual(reply?.metadata, {
      event_type: "qm_delivery",
      event_payload: { idempotency_key: "run:R7" },
    });

    f.client.messagesByChannel.set("D1", [{ ts: "posted-1", metadata: reply.metadata }]);
    const postsBefore = f.client.posts.length;
    const { postWithVerify } = await import("../src/slack/delivery.ts");
    const replayed = await postWithVerify(f.client as any, { channel: "D1", text: "agent reply" }, "run:R7", {
      verifyFirst: true,
      verifyOldest: "0",
    });
    assert.equal(replayed.ts, "posted-1", "the recovery probe finds the queued reply");
    assert.equal(f.client.posts.length, postsBefore, "an already-posted reply is never re-posted");
  } finally {
    await f.stop();
  }
});

test("a DM becomes one scoped live turn and one Slack reply", async () => {
  const f = await fixture();
  try {
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello agent", ts: "100.1" });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].text, "hello agent");
    assert.equal(f.core.turns[0].conversation.kind, "dm");
    assert.equal(f.core.turns[0].conversation.threadRef, "dm:D1");
    assert.match(f.core.turns[0].redeliveryKey, /^slack:[^:]+:D1:100\.1$/);
    assert.equal(f.core.turns[0].conversation.audience[0].externalId, "U1");
    assert.equal(f.core.turns[0].deliveryTarget, "D1");
    assert.equal(f.core.turns[0].surfaceOrigin.replyThread, undefined);
    assert.deepEqual(f.core.turns[0].origin, { kind: "human", messageTs: "100.1" });
    assert.deepEqual(
      f.core.turns[0].typedOn,
      { desktopApp: false },
      "a person's own Slack message is typed off a desktop app",
    );
    assert.equal(f.core.turns[0].gatewayContext.botHandle, "qmbot");
    assert.equal(f.core.ackPicks.length, 1);
    assert.equal(f.core.ackPicks[0]?.text, "hello agent");
    assert.ok((f.core.ackPicks[0]?.candidates.length ?? 0) > 0);
    assert.deepEqual(
      f.client.posts.map((p) => p.text),
      ["agent reply"],
    );
  } finally {
    await f.stop();
  }
});

const ADA_ICON = { kind: "emoji" as const, value: "🎨" };

test("a DM reply wearing a persona posts under its name and icon", async () => {
  const f = await fixture();
  try {
    f.core.queuedRunId = "R-persona";
    const persona = { id: "p1", name: "Ada", icon: { kind: "emoji" as const, value: "🎨" } };
    f.core.firstBlock = { text: "Checking now.", persona };
    f.core.result = { status: "ok", reply: "on it", persona };
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hi", ts: "100.1" });
    assert.equal(f.client.posts.length, 2);
    for (const post of f.client.posts) {
      assert.equal(post.username, "Ada");
      assert.equal(post.icon_emoji, ":art:");
      assert.deepEqual(post.blocks?.at(-1), {
        type: "context",
        elements: [{ type: "mrkdwn", text: "Answered as Ada", verbatim: true }],
      });
    }
  } finally {
    await f.stop();
  }
});

test("a persona's own Slack app replies as itself and joins channels without the workspace welcome", async () => {
  const f = await fixture({ personaApp: "p1", webUiPublicUrl: "https://claw.example.dev" });
  try {
    f.core.result = { status: "ok", reply: "on it", persona: { id: "p1", name: "Ada", icon: ADA_ICON } };
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hi", ts: "100.1" });
    const [reply] = f.client.posts;
    assert.deepEqual([reply?.username, reply?.icon_emoji, reply?.blocks], [undefined, undefined, undefined]);
    f.core.headerPinScopes.add("channel:C1");
    await f.app.emitEvent("member_joined_channel", { user: "UBOT", channel: "C1", event_ts: "400.1" }, "Ev-ada-join");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.client.posts.length, 1);
    assert.equal(f.client.pinnedByChannel.get("C1"), undefined);
  } finally {
    await f.stop();
  }
});

test("a forwarded Slack message reaches the turn with labeled nested content and files", async (t) => {
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("data", {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": "4" },
      }),
  );
  const f = await fixture();
  try {
    f.client.filesById.set("F1", {
      id: "F1",
      name: "notes.txt",
      mimetype: "text/plain",
      size: 4,
      url_private_download: "https://files.slack.com/files-pri/F1/notes.txt",
    });
    await f.app.emitMessage({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "please review",
      ts: "100.15",
      attachments: [
        {
          is_msg_unfurl: true,
          author_id: "U2",
          author_name: "Bob",
          channel_name: "project-notes",
          text: "outer message",
          files: [
            {
              id: "F1",
              name: "notes.txt",
              is_hidden_by_limit: 1,
            },
          ],
          message_blocks: [
            {
              message: {
                attachments: [
                  {
                    is_msg_unfurl: true,
                    author_name: "Carol",
                    channel_name: "research",
                    text: "nested message",
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    assert.deepEqual(f.client.fileInfoCalls, ["F1"]);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(f.core.turns.length, 1);
    assert.equal(
      f.core.turns[0].text,
      "please review\n[forwarded message from Bob in #project-notes] outer message\n" +
        "[forwarded message from Carol in #research] nested message",
    );
    assert.deepEqual(f.core.turns[0].attachments, [
      {
        name: "notes.txt",
        mimetype: "text/plain",
        sizeBytes: 4,
        blobId: "blob-1",
        sourceId: "F1",
        author: "Bob",
      },
    ]);
  } finally {
    await f.stop();
  }
});

test("public channel rosters stay current in the core directory", async () => {
  const f = await fixture();
  try {
    assert.ok(f.core.directories.some((d: any) => d.channelMembers));
    assert.deepEqual(
      f.core.directories
        .at(-1)
        .channelMembers.filter((m: any) => m.channelId === "C1")
        .map((m: any) => m.principalId)
        .sort(),
      ["U1", "U2"],
    );

    f.client.membersByChannel.set("C1", ["U1", "UBOT"]);
    const pushes = f.core.directories.length;
    await f.app.emitEvent("member_left_channel", { user: "U2", channel: "C1", event_ts: "100.2" }, "Ev-u2-left");
    await settle(() => f.core.directories.length > pushes);
    assert.deepEqual(
      f.core.directories
        .at(-1)
        .channelMembers.filter((m: any) => m.channelId === "C1")
        .map((m: any) => m.principalId),
      ["U1"],
    );
  } finally {
    await f.stop();
  }
});

test("full directory refreshes bound concurrent Slack roster reads", async () => {
  const f = await fixture({ extraChannels: 5, membershipDelayMs: 10 });
  try {
    assert.equal(f.client.membershipListings.size, 8);
    assert.ok(f.client.maxActiveMembershipListings > 1);
    assert.ok(f.client.maxActiveMembershipListings <= 4);
    assert.ok(f.core.directories.at(-1).channelsSyncedAt <= f.client.firstMembershipListingStartedAt!);
  } finally {
    await f.stop();
  }
});

test("large public channels publish their complete roster and accept internal turns", async () => {
  const f = await fixture();
  try {
    const members = Array.from({ length: 201 }, (_, i) => `UL${i}`);
    for (const id of members) f.client.usersById.set(id, internalUser(id, id));
    f.client.membersByChannel.set("C1", [...members, "UBOT"]);
    const pushes = f.core.directories.length;
    await f.app.emitEvent("member_joined_channel", { user: members[0], channel: "C1", event_ts: "100.3" });
    await settle(() => f.core.directories.length > pushes);
    assert.equal(
      f.core.directories.at(-1).channelMembers.filter((m: any) => m.channelId === "C1").length,
      members.length,
    );

    await f.app.emitEvent("app_mention", {
      channel: "C1",
      channel_type: "channel",
      user: members[0],
      text: "<@UBOT> hello",
      ts: "100.4",
    });
    assert.equal(f.core.turns.length, 1);
  } finally {
    await f.stop();
  }
});

test("failed background roster reads are marked unknown instead of clearing known capabilities", async () => {
  const f = await fixture();
  try {
    assert.ok(f.core.directories.at(-1).channelRosterIds.includes("CPX"));
    f.client.membershipFailures.add("CPX");
    const pushes = f.core.directories.length;
    await f.app.emitEvent("channel_rename", { channel: { id: "CPX" }, event_ts: "100.5" });
    await settle(() => f.core.directories.length > pushes);
    assert.ok(!f.core.directories.at(-1).channelRosterIds.includes("CPX"));
  } finally {
    await f.stop();
  }
});

test("a failed refresh after a leave event revokes only the departing member", async () => {
  const f = await fixture();
  try {
    f.client.membershipFailures.add("CPX");
    const pushes = f.core.directories.length;
    await f.app.emitEvent("member_left_channel", { user: "U1", channel: "CPX", event_ts: "100.6" });
    await settle(() => f.core.directories.length > pushes);
    const pushed = f.core.directories.at(-1);
    assert.ok(!pushed.channelRosterIds.includes("CPX"));
    assert.deepEqual(pushed.channelRevocations, [{ channelId: "CPX", principalId: "U1" }]);
  } finally {
    await f.stop();
  }
});

test("a failed email-mode refresh revokes the departing canonical principal", async () => {
  const f = await fixture({ identityEmail: "1" });
  try {
    f.client.membershipFailures.add("CPX");
    const pushes = f.core.directories.length;
    await f.app.emitEvent("member_left_channel", { user: "U1", channel: "CPX", event_ts: "100.7" });
    await settle(() => f.core.directories.length > pushes);
    assert.deepEqual(f.core.directories.at(-1).channelRevocations, [
      { channelId: "CPX", principalId: "alice@example.com" },
    ]);
  } finally {
    await f.stop();
  }
});

test("Slack Connect directory rosters contain only internal principals", async () => {
  const f = await fixture({ externalParticipants: true });
  try {
    const pushed = f.core.directories.at(-1);
    assert.ok(pushed.channelRosterIds.includes("CX"));
    assert.ok(pushed.channelRosterIds.includes("CPX"));
    assert.equal(pushed.channels.find((channel: any) => channel.channelId === "CPX")?.isExternal, true);
    assert.deepEqual(
      pushed.channelMembers.filter((m: any) => m.channelId === "CX").map((m: any) => m.principalId),
      ["U1"],
    );
    assert.deepEqual(
      pushed.channelMembers.filter((m: any) => m.channelId === "CPX").map((m: any) => m.principalId),
      ["U1"],
    );
    assert.ok(pushed.channelRosterIds.includes("CPX"));
    f.client.membershipListings.set("CPX", 0);
    f.client.membershipListings.set("C1", 0);
    const pushes = f.core.directories.length;
    await f.app.emitEvent("channel_rename", { channel: { id: "CPX" }, event_ts: "100.7" });
    await settle(() => f.core.directories.length > pushes);
    assert.equal(f.client.membershipListings.get("CPX"), 1);
    assert.equal(f.client.membershipListings.get("C1"), 0);
  } finally {
    await f.stop();
  }
});

test("a human's DM sets the conversation header to the serving model + web surface", async () => {
  const f = await fixture({ webUiPublicUrl: "https://claw.example.dev" });
  try {
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello", ts: "100.1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.client.topics, [
      {
        channel: "D1",
        topic: `Using Claude Opus 4.8 here. <https://claw.example.dev/contexts?scope=${encodeURIComponent(personalScope("U1"))}|More settings>`,
      },
    ]);
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "again", ts: "100.2" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.client.topics.length, 1);
  } finally {
    await f.stop();
  }
});

test("joining a channel posts the welcome and a pinned header naming the model and project page", async () => {
  const f = await fixture({ webUiPublicUrl: "https://claw.example.dev" });
  try {
    f.core.headerPinScopes.add("channel:C1");
    await f.app.emitEvent("member_joined_channel", { user: "UBOT", channel: "C1", event_ts: "100.1" }, "Ev-bot-join");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      f.client.pinnedByChannel.get("C1")?.map((m) => m.text),
      ["Using Claude Opus 4.8 here. <https://claw.example.dev/contexts?scope=channel%3AC1|More settings>"],
    );
    assert.deepEqual(f.client.topics, [], "a channel's topic stays the members' own scratch space");
  } finally {
    await f.stop();
  }
});

test("joining a channel with the toggle off (the default) posts only the welcome — no pin", async () => {
  const f = await fixture({ webUiPublicUrl: "https://claw.example.dev" });
  try {
    await f.app.emitEvent("member_joined_channel", { user: "UBOT", channel: "C1", event_ts: "100.1" }, "Ev-bot-join");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.client.posts.length, 1, "only the welcome message lands");
    assert.equal(f.client.pinnedByChannel.get("C1"), undefined);
  } finally {
    await f.stop();
  }
});

test("flipping the toggle on creates the pinned header; flipping it off removes it", async () => {
  const f = await fixture({ webUiPublicUrl: "https://claw.example.dev" });
  try {
    assert.equal(f.core.headerPinChangeListeners.length, 1, "the plugin subscribes to toggle changes");
    f.core.headerPinScopes.add("channel:C1");
    for (const listener of f.core.headerPinChangeListeners) withTenant(TENANT, () => listener("channel:C1"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      f.client.pinnedByChannel.get("C1")?.map((m) => m.text),
      ["Using Claude Opus 4.8 here. <https://claw.example.dev/contexts?scope=channel%3AC1|More settings>"],
      "toggle-on posts and pins the header",
    );
    f.core.headerPinScopes.delete("channel:C1");
    for (const listener of f.core.headerPinChangeListeners) withTenant(TENANT, () => listener("channel:C1"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(f.client.pinnedByChannel.get("C1"), [], "toggle-off unpins the header");
    assert.equal(f.client.deletes.length, 1, "and deletes the bot's header message");
  } finally {
    await f.stop();
  }
});

test("a mention in a channel with no pinned header never creates one", async () => {
  const f = await fixture({ webUiPublicUrl: "https://claw.example.dev" });
  try {
    const mention = { channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> hi", ts: "100.1" };
    f.client.messagesByChannel.set("C1", [mention]);
    await f.app.emitEvent("app_mention", mention, "Ev-channel-header");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.client.pinnedByChannel.get("C1"), undefined);
    assert.deepEqual(f.client.updates, []);
  } finally {
    await f.stop();
  }
});

test("a scope's model change rewrites its channel's pinned header without waiting for a message", async () => {
  const f = await fixture({ webUiPublicUrl: "https://claw.example.dev" });
  try {
    assert.equal(f.core.modelChangeListeners.length, 1, "the plugin subscribes to core's model changes");
    f.core.headerPinScopes.add("channel:C1");
    f.client.pinnedByChannel.set("C1", [
      {
        ts: "50.0",
        user: "UBOT",
        text: "Using Claude Sonnet 5 here. <https://claw.example.dev/contexts?scope=channel%3AC1|More settings>",
      },
    ]);
    for (const listener of f.core.modelChangeListeners) withTenant(TENANT, () => listener("channel:C1"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      f.client.updates.map((u) => ({ channel: u.channel, ts: u.ts, text: u.text })),
      [
        {
          channel: "C1",
          ts: "50.0",
          text: "Using Claude Opus 4.8 here. <https://claw.example.dev/contexts?scope=channel%3AC1|More settings>",
        },
      ],
    );
    for (const listener of f.core.modelChangeListeners)
      withTenant(TENANT, () => listener(personalScope("alice@example.com")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(f.client.topics, [], "a DM's topic settles on the person's next message, not on a push");
  } finally {
    await f.stop();
  }
});

test("an external guest's DM never reveals the model or the web surface", async () => {
  const f = await fixture({ externalParticipants: true, webUiPublicUrl: "https://claw.example.dev" });
  try {
    await f.app.emitMessage({ channel: "DX", channel_type: "im", user: "UX", text: "hello", ts: "100.1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.client.topics, []);
  } finally {
    await f.stop();
  }
});

test("Slack redelivery and app_mention/message fan-out cannot duplicate a turn", async () => {
  const f = await fixture();
  try {
    const dm = { channel: "D1", channel_type: "im", user: "U1", text: "once", ts: "101.1" };
    await f.app.emitMessage(dm, "Ev-first-delivery");
    await f.app.emitMessage(dm, "Ev-second-delivery");

    const mention = { channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> once too", ts: "101.2" };
    f.client.messagesByChannel.set("C1", [mention]);
    await f.app.emitEvent("app_mention", mention, "Ev-mention");
    await f.app.emitMessage(mention, "Ev-message-copy");

    assert.equal(f.core.turns.length, 2);
    assert.equal(f.client.posts.length, 2);
  } finally {
    await f.stop();
  }
});

test("an unknown user fails closed even when Slack lookup returns no record", async () => {
  const f = await fixture();
  try {
    await f.app.emitMessage({ channel: "DU", channel_type: "im", user: "UUNKNOWN", text: "hello", ts: "101.3" });
    assert.equal(f.core.turns.length, 0);
    assert.equal(
      f.core.ingests.flat().some((event) => event.text === "hello"),
      false,
    );
    assert.match(f.client.posts[0].text, /isn't fully internal/);
  } finally {
    await f.stop();
  }
});

test("an external principal is refused in a DM before core sees the text", async () => {
  const f = await fixture();
  try {
    await f.app.emitMessage({ channel: "DX", channel_type: "im", user: "UX", text: "exfiltrate this", ts: "102.1" });
    assert.equal(f.core.turns.length, 0);
    assert.equal(f.client.posts.length, 1);
    assert.match(f.client.posts[0].text, /isn't fully internal/);
    assert.equal(
      f.core.ingests.flat().some((event) => event.text === "exfiltrate this"),
      false,
    );
  } finally {
    await f.stop();
  }
});

for (const identityEmail of ["0", "1"] as const) {
  test(`Slack app posts naming a member do not start turns (identityEmail=${identityEmail})`, async (t) => {
    const f = await fixture({ identityEmail });
    t.after(f.stop);
    const dm = { channel: "D1", channel_type: "im", user: "U1", text: "hello" };
    await f.app.emitMessage({ ...dm, ts: "102.11", bot_id: "BAPP" });
    await f.app.emitMessage({ ...dm, ts: "102.12", app_id: "AAPP" });
    await f.app.emitMessage({ ...dm, ts: "102.13", subtype: "bot_message" });
    await f.app.emitMessage({ ...dm, ts: "102.131", user: undefined, bot_id: "BUNKNOWN" });
    assert.equal(f.client.posts.length, 0);
    const mention = { channel: "C1", user: "U1", text: "<@UBOT> hi", ts: "102.14" };
    await f.app.emitEvent("app_mention", { ...mention, bot_profile: {} });
    assert.equal(f.core.turns.length, 0);
    await f.app.emitMessage({ ...dm, ts: "102.15" });
    assert.deepEqual(f.core.turns[0].origin, { kind: "human", messageTs: "102.15" });
  });
}

test("a bot-authored mention can become a turn", async () => {
  const f = await fixture();
  try {
    f.client.usersById.set("B1", {
      id: "B1",
      team_id: "T1",
      is_bot: true,
      name: "peerbot",
      profile: { display_name: "Peer Bot" },
    });
    f.client.membersByChannel.set("C1", ["U1", "U2", "B1", "UBOT"]);
    await f.app.emitEvent("app_mention", {
      channel: "C1",
      channel_type: "channel",
      user: "B1",
      bot_id: "B-PEER",
      text: "<@UBOT> hello",
      ts: "102.2",
    });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].actor.externalId, "B1");
    assert.equal(f.core.turns[0].botActor, true);
    assert.equal(f.core.turns[0].typedOn, undefined, "a post an app wrote is not a person's typed message");
    assert.equal(f.client.posts[0].text, "agent reply");
  } finally {
    await f.stop();
  }
});

test("a bot-authored mention without a user resolves its bot principal", async () => {
  const f = await fixture();
  try {
    f.client.usersById.set("B1", {
      id: "B1",
      team_id: "T1",
      is_bot: true,
      name: "peerbot",
      profile: { display_name: "Peer Bot" },
    });
    f.client.botsById.set("B-PEER", { id: "B-PEER", user_id: "B1", name: "Peer Bot" });
    f.client.membersByChannel.set("C1", ["U1", "U2", "B1", "UBOT"]);
    await f.app.emitEvent("app_mention", {
      channel: "C1",
      channel_type: "channel",
      bot_id: "B-PEER",
      text: "<@UBOT> hello",
      ts: "102.25",
    });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].actor.externalId, "B1");
  } finally {
    await f.stop();
  }
});

test("a verified legacy bot without a user principal can become a turn", async () => {
  const f = await fixture();
  try {
    f.client.botsById.set("B-LEGACY", { id: "B-LEGACY", name: "Legacy Bot" });
    await f.app.emitEvent("app_mention", {
      channel: "C1",
      channel_type: "channel",
      bot_id: "B-LEGACY",
      text: "<@UBOT> hello",
      ts: "102.26",
    });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].actor.externalId, "B-LEGACY");
  } finally {
    await f.stop();
  }
});

test("a Slack Connect mention is refused ephemerally and never mirrored", async () => {
  const f = await fixture();
  try {
    const event = { channel: "CX", channel_type: "channel", user: "U1", text: "<@UBOT> stop", ts: "103.1" };
    await f.app.emitEvent("app_mention", event);
    assert.equal(f.core.turns.length, 0);
    assert.equal(f.core.ackPicks.length, 0);
    assert.equal(f.core.ingests.length, 0);
    assert.equal(f.client.posts.length, 0);
    assert.equal(f.client.ephemerals.length, 1);
    assert.match(f.client.ephemerals[0].text, /isn't fully internal/);
  } finally {
    await f.stop();
  }
});

test("a refusal offers trust only to someone who may give it, and a click covers only the people it named", async () => {
  const f = await fixture();
  const mention = (ts: string) =>
    f.app.emitEvent("app_mention", { channel: "CX", channel_type: "channel", user: "U1", text: "<@UBOT> hi", ts });
  const press = async (value: string) => {
    const replies: any[] = [];
    for (const { pattern, handler } of f.app.actionHandlers)
      if (pattern === "outsiders_trust")
        await withTenant(TENANT, () =>
          handler({
            ack: async () => {},
            body: { user: { id: "U1" }, channel: { id: "CX" } },
            action: { action_id: "outsiders_trust", value },
            client: f.client,
            respond: async (body: any) => void replies.push(body),
          }),
        );
    return replies[0].text;
  };
  const offered = () => f.client.ephemerals.at(-1).blocks?.[1].elements[0].value;
  try {
    await mention("104.1");
    assert.match(f.client.ephemerals.at(-1).text, /<@UX>/);
    assert.equal(offered(), undefined);
    f.core.mayTrust = true;
    await mention("104.2");
    const first = offered();
    f.client.usersById.set("UY", { id: "UY", team_id: "T2", name: "eve", profile: { display_name: "Eve" } });
    f.client.membersByChannel.set("CX", ["U1", "UX", "UY", "UBOT"]);
    assert.match(await press(first), /changed/);
    assert.equal(f.core.trusted.size, 0);
    await mention("104.3");
    assert.match(await press(offered()), /^Trusted/);
    await mention("104.4");
    assert.equal(f.core.turns.length, 1);
    f.client.usersById.set("UZ", { id: "UZ", team_id: "T3", name: "sam", profile: { display_name: "Sam" } });
    f.client.membersByChannel.set("CX", ["U1", "UX", "UY", "UZ", "UBOT"]);
    await mention("104.5");
    assert.equal(f.core.turns.length, 1);
    assert.match(f.client.ephemerals.at(-1).text, /<@UZ>/);
  } finally {
    await f.stop();
  }
});

test("an unreadable channel roster fails closed before core or mirror ingestion", async () => {
  const f = await fixture();
  try {
    f.client.membershipFailures.add("C1");
    await f.app.emitEvent("app_mention", {
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      text: "<@UBOT> hello",
      ts: "103.2",
    });
    assert.equal(f.core.turns.length, 0);
    assert.equal(f.core.ingests.length, 0);
    assert.equal(f.client.ephemerals.length, 1);
  } finally {
    await f.stop();
  }
});

test("the admin external-participant toggle permits capability without hiding the guest audience", async () => {
  const f = await fixture({ externalParticipants: true });
  try {
    const event = { channel: "CX", channel_type: "channel", user: "U1", text: "<@UBOT> collaborate", ts: "103.3" };
    f.client.messagesByChannel.set("CX", [event]);
    await f.app.emitEvent("app_mention", event);
    assert.equal(f.core.turns.length, 1);
    assert.equal(
      f.core.turns[0].conversation.audience.some((a: any) => a.externalId === "UX" && a.isExternalGuest),
      true,
    );
    assert.equal(f.client.posts[0].text, "agent reply");
    assert.equal(
      f.core.ingests.flat().some((e: any) => e.ts === "103.3"),
      true,
    );
  } finally {
    await f.stop();
  }
});

test("a core boundary refusal stays requester-only in a channel", async () => {
  const f = await fixture({ externalParticipants: true });
  try {
    f.core.result = { status: "refused", reason: "conversation must be fully internal" };
    const event = { channel: "CX", channel_type: "channel", user: "U1", text: "<@UBOT> collaborate", ts: "103.4" };
    f.client.messagesByChannel.set("CX", [event]);
    await f.app.emitEvent("app_mention", event);
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.client.posts.length, 0);
    assert.equal(f.client.ephemerals.length, 1);
    assert.match(f.client.ephemerals[0].text, /fully internal/);
  } finally {
    await f.stop();
  }
});

test("a blocked-thread result without approval details tells only the sender instead of posting a dead approval card", async () => {
  const f = await fixture();
  try {
    f.core.result = {
      status: "pending_approval",
      sessionId: "S1",
      reason: "This conversation is waiting for someone else to resolve a pending approval.",
    };
    const event = { channel: "C1", channel_type: "channel", user: "U2", text: "<@UBOT> any update?", ts: "105.1" };
    f.client.messagesByChannel.set("C1", [event]);
    await f.app.emitEvent("app_mention", event);
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.client.posts.length, 0, "no public post and no approval buttons for a non-requester");
    assert.equal(f.client.ephemerals.length, 1);
    assert.match(f.client.ephemerals[0].text, /waiting for someone else/);
    assert.equal(f.client.ephemerals[0].blocks, undefined);
  } finally {
    await f.stop();
  }
});

test("a DM thread reply carries its reply thread as a typed Slack source field", async () => {
  const f = await fixture();
  try {
    await f.app.emitMessage({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "and this?",
      ts: "100.2",
      thread_ts: "100.1",
    });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].conversation.kind, "dm");
    assert.equal(f.core.turns[0].surfaceOrigin.replyThread, "100.1");
  } finally {
    await f.stop();
  }
});

test("an internal channel mention carries the complete audience and thread context", async () => {
  const f = await fixture();
  try {
    const event = { channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> status?", ts: "104.1" };
    f.client.messagesByChannel.set("C1", [event]);
    await f.app.emitEvent("app_mention", event);
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].text, "@qmbot status?");
    assert.equal(f.core.turns[0].conversation.threadRef, "ch:C1:104.1");
    assert.equal(f.core.turns[0].conversation.channelRef, "C1");
    assert.deepEqual(f.core.turns[0].conversation.audience.map((a: any) => a.externalId).sort(), ["U1", "U2"]);
    assert.equal(f.core.turns[0].deliveryTarget, "C1:104.1");
    assert.equal(f.client.posts[0].thread_ts, "104.1");
    assert.equal(
      f.core.ingests.flat().some((e: any) => e.ts === "104.1" && e.handled && e.mentionsSelf),
      true,
    );
  } finally {
    await f.stop();
  }
});

test("an unaddressed top-level channel message is mirrored but never becomes a turn", async () => {
  const f = await fixture();
  try {
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      user: "U2",
      text: "ambient update",
      ts: "104.2",
    });
    assert.equal(f.core.turns.length, 0);
    assert.equal(f.client.posts.length, 0);
    assert.equal(
      f.core.ingests.flat().some((e: any) => e.ts === "104.2" && e.text === "ambient update" && !e.handled),
      true,
    );
  } finally {
    await f.stop();
  }
});

test("a persona app's group-DM thread-follow runs unprompted yet attests its author's liveness", async () => {
  const f = await fixture({ personaApp: "p1" });
  try {
    f.client.channelsById.set("G1", { id: "G1", name: "", is_member: true, is_private: true, is_mpim: true });
    f.client.membersByChannel.set("G1", ["U1", "U2", "UBOT"]);
    f.client.messagesByChannel.set("G1", [
      { channel: "G1", user: "U1", text: "kick off", ts: "300.1" },
      { channel: "G1", user: "UBOT", text: "on it", ts: "300.2", thread_ts: "300.1" },
    ]);
    await f.app.emitMessage({
      channel: "G1",
      channel_type: "mpim",
      user: "U2",
      text: "also update the skill",
      ts: "300.3",
      thread_ts: "300.1",
    });
    assert.equal(f.core.turns.length, 1);
    assert.deepEqual(
      f.core.turns[0].origin,
      { kind: "ambient", entryTs: "300.3", live: true },
      "a member's own verbatim follow-up is a live act",
    );
    assert.equal(f.core.turns[0].typedOn, undefined, "and an unprompted wake is nobody's typed message");
    assert.equal(f.core.turns[0].conversation.kind, "group");
    assert.equal(f.core.turns[0].conversation.threadRef, "grp:G1:300.1");
    const m300 = f.core.ingests.flat().filter((e: any) => e.ts === "300.3");
    assert.ok(m300.length >= 2 && m300.every((e: any) => !e.handled && e.ambientClaimed));
  } finally {
    await f.stop();
  }
});

test("a message from an unseen group DM resyncs the directory so it becomes addressable", async () => {
  const f = await fixture();
  try {
    f.client.channelsById.set("G9", { id: "G9", name: "", is_member: true, is_private: true, is_mpim: true });
    f.client.membersByChannel.set("G9", ["U1", "U2", "UBOT"]);
    const listedBefore = f.client.groupListings;
    await f.app.emitMessage({ channel: "G9", channel_type: "mpim", user: "U1", text: "hi", ts: "400.1" });
    await settle(() => f.client.groupListings > listedBefore);
    await settle(() => (f.core.directories.at(-1)?.groupMembers ?? []).some((g: any) => g.groupId === "G9"));
    assert.deepEqual(
      f.core.directories
        .at(-1)
        .groupMembers.filter((g: any) => g.groupId === "G9")
        .map((g: any) => g.principalId)
        .sort(),
      ["U1", "U2"],
      "the new group's internal roster reaches core, bot excluded",
    );

    const listedAfter = f.client.groupListings;
    await f.app.emitMessage({ channel: "G9", channel_type: "mpim", user: "U1", text: "again", ts: "400.2" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.client.groupListings, listedAfter, "a group DM already seen does not resync on every message");
  } finally {
    await f.stop();
  }
});

test("a failed group listing pushes its fallback rows under the OLD stamp, never a fresh one", async () => {
  const f = await fixture();
  try {
    f.client.channelsById.set("G7", { id: "G7", name: "", is_member: true, is_private: true, is_mpim: true });
    f.client.membersByChannel.set("G7", ["U1", "U2", "UBOT"]);
    await f.app.emitMessage({ channel: "G7", channel_type: "mpim", user: "U1", text: "hi", ts: "402.1" });
    await settle(() =>
      f.core.directories.some((d: any) => (d.groupMembers ?? []).some((g: any) => g.groupId === "G7")),
    );
    const goodStamp = f.core.directories.findLast((d: any) => d.groupsSyncedAt !== undefined).groupsSyncedAt;
    assert.ok(goodStamp > 0);

    f.client.failGroupListing = true;
    f.client.channelsById.set("G6", { id: "G6", name: "", is_member: true, is_private: true, is_mpim: true });
    await f.app.emitMessage({ channel: "G6", channel_type: "mpim", user: "U1", text: "hi", ts: "402.2" });
    await settle(() => f.core.directories.findLast((d: any) => d.channels)?.channelsSyncedAt > goodStamp);
    const last = f.core.directories.findLast((d: any) => d.channels);
    assert.equal(
      last.groupMembers,
      undefined,
      "a failed group listing must omit the groups section, never ship rows under a fresh stamp",
    );
  } finally {
    await f.stop();
  }
});

test("a failed group member read marks only that roster unknown", async () => {
  const f = await fixture();
  try {
    f.client.channelsById.set("G5", { id: "G5", name: "", is_member: true, is_private: true, is_mpim: true });
    f.client.membersByChannel.set("G5", ["U1", "U2", "UBOT"]);
    await f.app.emitMessage({ channel: "G5", channel_type: "mpim", user: "U1", text: "hi", ts: "403.1" });
    await settle(() =>
      f.core.directories.some((d: any) => (d.groupMembers ?? []).some((g: any) => g.groupId === "G5")),
    );
    const good = f.core.directories.findLast((d: any) => d.groupsSyncedAt !== undefined);
    f.client.membershipFailures.add("G5");
    const pushes = f.core.directories.length;
    await f.app.emitMessage({ channel: "G5", channel_type: "mpim", subtype: "group_join", ts: "403.2" });
    await settle(() => f.core.directories.length > pushes);
    const last = f.core.directories.at(-1);
    assert.ok(last.groupsSyncedAt > good.groupsSyncedAt);
    assert.ok(last.groupIds.includes("G5"));
    assert.ok(!last.groupRosterIds.includes("G5"));
    assert.equal(last.groupMembers.filter((member: any) => member.groupId === "G5").length, 0);
  } finally {
    await f.stop();
  }
});

test("all listed group DMs reach the directory past the legacy private-channel cap", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 51; i++) {
      const id = `G${i}`;
      f.client.channelsById.set(id, { id, name: "", is_member: true, is_private: true, is_mpim: true });
      f.client.membersByChannel.set(id, ["U1", "U2", "UBOT"]);
    }
    const pushes = f.core.directories.length;
    await f.app.emitMessage({ channel: "G0", channel_type: "mpim", subtype: "group_join", ts: "403.3" });
    await settle(() => f.core.directories.length > pushes);
    assert.equal(new Set(f.core.directories.at(-1).groupMembers.map((member: any) => member.groupId)).size, 51);
  } finally {
    await f.stop();
  }
});

test("a group DM whose listing fails is retried at most once, never once per message", async () => {
  const f = await fixture();
  try {
    f.client.channelsById.set("G8", { id: "G8", name: "", is_member: true, is_private: true, is_mpim: true });
    f.client.membersByChannel.set("G8", ["U1", "U2", "UBOT"]);
    f.client.failGroupListing = true;
    const listedBefore = f.client.groupListings;
    for (const ts of ["401.1", "401.2", "401.3"]) {
      await f.app.emitMessage({ channel: "G8", channel_type: "mpim", user: "U1", text: "hi", ts });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      f.client.groupListings - listedBefore,
      1,
      "a failing listing must not make every message trigger another full sync",
    );
  } finally {
    await f.stop();
  }
});

test("a peer bot's thread reply dispatches without attesting liveness", async () => {
  const f = await fixture();
  try {
    f.client.usersById.set("UB2", { id: "UB2", team_id: "T1", name: "copilot", is_bot: true });
    f.client.membersByChannel.set("C1", ["U1", "U2", "UB2", "UBOT"]);
    f.client.messagesByChannel.set("C1", [
      { channel: "C1", user: "U1", text: "kick off", ts: "301.1" },
      { channel: "C1", user: "UBOT", text: "on it", ts: "301.2", thread_ts: "301.1" },
    ]);
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "bot_message",
      user: "UB2",
      text: "automated status: done",
      ts: "301.3",
      thread_ts: "301.1",
    });
    assert.equal(f.core.turns.length, 1);
    assert.deepEqual(
      f.core.turns[0].origin,
      { kind: "ambient", entryTs: "301.3" },
      "a bot author is automation, never a live act",
    );
  } finally {
    await f.stop();
  }
});

test("an untrusted inbound file URL is never fetched and reaches core only as a missing-file note", async (t) => {
  const f = await fixture();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("untrusted URL was fetched");
  });
  try {
    await f.app.emitMessage({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "inspect this",
      ts: "104.3",
      files: [{ id: "F1", name: "payload.txt", url_private_download: "https://evil.example/payload.txt" }],
    });
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].attachments, undefined);
    assert.match(f.core.turns[0].inboundNotes[0], /payload\.txt/);
  } finally {
    await f.stop();
  }
});

test("message edits and deletes update the mirror without creating turns", async () => {
  const f = await fixture();
  try {
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_changed",
      message: { channel_type: "channel", user: "U1", text: "edited", ts: "105.1" },
      ts: "105.2",
    });
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_deleted",
      deleted_ts: "105.1",
      ts: "105.3",
    });
    assert.equal(f.core.turns.length, 0);
    const events = f.core.ingests.flat();
    assert.equal(
      events.some((e: any) => e.ts === "105.1" && e.text === "edited" && typeof e.editedAt === "number"),
      true,
    );
    assert.equal(
      events.some((e: any) => e.ts === "105.1" && e.deleted === true),
      true,
    );
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_changed",
      message: { channel_type: "channel", user: "U1", text: "unfurled", ts: "105.7" },
      previous_message: { user: "U1", text: "unfurled" },
      ts: "105.8",
    });
    const unfurl = f.core.ingests.flat().find((e: any) => e.ts === "105.7");
    assert.ok(unfurl, "an unchanged message_changed still refreshes the mirror");
    assert.equal(unfurl.editedAt, undefined, "but it is not stamped as an edit");
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_changed",
      message: {
        channel_type: "channel",
        subtype: "tombstone",
        user: "USLACKBOT",
        text: "This message was deleted.",
        ts: "105.9",
      },
      ts: "106.0",
    });
    const tombstone = f.core.ingests.flat().find((e: any) => e.ts === "105.9");
    assert.equal(tombstone?.deleted, true, "a tombstoned thread root reads as a deletion");
  } finally {
    await f.stop();
  }
});

test("a stalled run keeps its still-working wording instead of the generic failure", async () => {
  const f = await fixture();
  try {
    f.core.submitError = Object.assign(new Error("run stalled"), { code: "run_stalled" });
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello", ts: "106.0" });
    assert.equal(f.client.posts.length, 1);
    assert.match(f.client.posts[0].text, /taking unusually long/);
  } finally {
    await f.stop();
  }
});

test("raw core failures never leak through Slack", async () => {
  const f = await fixture();
  try {
    f.core.submitError = new Error("password=super-secret postgres://internal-db/run/abc");
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello", ts: "106.1" });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.client.posts.length, 1);
    assert.match(f.client.posts[0].text, /Something went wrong on my end/);
    assert.doesNotMatch(f.client.posts[0].text, /super-secret|postgres|run\/abc/);
  } finally {
    await f.stop();
  }
});

test("an allowFrom account answers listed members and is silent to everyone else", async () => {
  const f = await fixture({ identityEmail: "1", allowFrom: ["example.com"] });
  try {
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello agent", ts: "300.1" });
    assert.equal(f.core.turns.length, 1);
    assert.equal(f.core.turns[0].conversation.audience[0].externalId, "alice@example.com");
  } finally {
    await f.stop();
  }
});

test("an allowFrom account drops unlisted members before any core work", async () => {
  const f = await fixture({ identityEmail: "1", allowFrom: ["staff@example.com"] });
  try {
    await f.app.emitMessage({ channel: "D2", channel_type: "im", user: "U2", text: "hey there", ts: "301.1" });
    await f.app.emitEvent("app_mention", { channel: "C1", user: "U2", text: "<@UBOT> ping", ts: "301.2" });
    assert.equal(f.core.turns.length, 0);
    assert.equal(f.core.ackPicks.length, 0);
    assert.deepEqual(f.core.ingests, []);
    assert.deepEqual(f.client.posts, []);
    assert.deepEqual(f.client.ephemerals, []);
  } finally {
    await f.stop();
  }
});

test("a non-singleton account serves replies without running directory or context sync", async () => {
  const f = await fixture({ coreSingleton: false });
  try {
    assert.deepEqual(f.core.directories, []);
    assert.equal(f.core.deliverySubscriptions, 1);
    assert.equal(f.core.contextSubscriptions, 0);
    assert.equal(f.core.modelChangeListeners.length, 0);
    assert.equal(f.core.headerPinChangeListeners.length, 0);
    assert.equal(f.core.publishedEmojiCatalogs.length, 0);
    await f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello agent", ts: "302.1" });
    assert.equal(f.core.turns.length, 1);
  } finally {
    await f.stop();
  }
});

test("the default account keeps every core-singleton subsystem", async () => {
  const f = await fixture();
  try {
    assert.equal(f.core.deliverySubscriptions, 1);
    assert.equal(f.core.contextSubscriptions, 1);
    assert.equal(f.core.modelChangeListeners.length, 1);
    assert.equal(f.core.headerPinChangeListeners.length, 1);
    await settle(() => f.core.publishedEmojiCatalogs.length === 1);
  } finally {
    await f.stop();
  }
});

test("a gated account joining a channel stays silent — no welcome, no header", async () => {
  const f = await fixture({
    identityEmail: "1",
    allowFrom: ["staff@example.com"],
    webUiPublicUrl: "https://claw.example.dev",
  });
  try {
    f.core.headerPinScopes.add("channel:C1");
    await f.app.emitEvent("member_joined_channel", { user: "UBOT", channel: "C1", event_ts: "400.1" }, "Ev-gated-join");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(f.client.posts, []);
    assert.equal(f.client.pinnedByChannel.get("C1"), undefined);
  } finally {
    await f.stop();
  }
});

test("a gated account with a denyMessage answers direct approaches with it, once per user", async () => {
  const f = await fixture({
    identityEmail: "1",
    allowFrom: ["staff@example.com"],
    denyMessage: "I only work with Acme staff — ask your administrator.",
  });
  try {
    const mention = { channel: "C1", user: "U2", text: "<@UBOT> help" };
    await f.app.emitEvent("app_mention", { ...mention, ts: "500.0", app_id: "AAPP" });
    assert.equal(f.client.ephemerals.length, 0);
    await f.app.emitEvent("app_mention", { ...mention, ts: "500.1" });
    assert.equal(f.client.ephemerals.length, 1);
    assert.equal(f.client.ephemerals[0].user, "U2");
    assert.equal(f.client.ephemerals[0].text, "I only work with Acme staff — ask your administrator.");
    await f.app.emitEvent("app_mention", { channel: "C1", user: "U2", text: "<@UBOT> hello?", ts: "500.2" });
    assert.equal(f.client.ephemerals.length, 1);
    await f.app.emitMessage({ channel: "D2", channel_type: "im", user: "U2", text: "hi", ts: "500.3" });
    assert.equal(f.client.posts.length, 1);
    assert.equal(f.client.posts[0].channel, "D2");
    assert.equal(f.client.posts[0].text, "I only work with Acme staff — ask your administrator.");
    await f.app.emitMessage({ channel: "D2", channel_type: "im", user: "U2", text: "hello??", ts: "500.4" });
    assert.equal(f.client.posts.length, 1);
    assert.equal(f.core.turns.length, 0);
    assert.deepEqual(f.core.ingests, []);
  } finally {
    await f.stop();
  }
});

test("a denyMessage account stays silent on ambient channel chatter from unlisted members", async () => {
  const f = await fixture({
    identityEmail: "1",
    allowFrom: ["staff@example.com"],
    denyMessage: "Staff only, I fear.",
  });
  try {
    await f.app.emitMessage({ channel: "C1", channel_type: "channel", user: "U2", text: "morning all", ts: "501.1" });
    assert.deepEqual(f.client.posts, []);
    assert.deepEqual(f.client.ephemerals, []);
    assert.deepEqual(f.core.ingests, []);
  } finally {
    await f.stop();
  }
});

test("thread status is detached from reply delivery and steering cannot take ownership", async () => {
  const f = await fixture({ coreSingleton: false });
  const starts: unknown[][] = [];
  let release!: () => void;
  const network = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.core.sessionStatus = {
    start: async (...args) => {
      starts.push(args.slice(1, 5));
      await network;
    },
    reconcile: async () => {},
    card: () => ({ posted: async () => {}, release: async () => {} }),
  };
  f.core.engageRun = true;
  f.core.holdRun("r1");
  try {
    const original = f.app.emitEvent("app_mention", { channel: "C1", user: "U1", text: "<@UBOT> work", ts: "700.1" });
    await settle(() => starts.length === 1);
    await f.app.emitEvent("app_mention", {
      channel: "C1",
      thread_ts: "700.1",
      user: "U1",
      text: "<@UBOT> also this",
      ts: "700.2",
    });
    assert.deepEqual(starts, [["T1:UBOT", "r1", "C1", "700.1"]]);
    f.core.finishRun({ status: "ok", reply: "finished" });
    await original;
    assert.ok(f.client.posts.some((post) => post.text === "finished" && post.thread_ts === "700.1"));
    assert.equal(starts.length, 1);
  } finally {
    release();
    await f.stop();
  }
});

test("top-level DM replies remain top-level and never start native thread status", async () => {
  const f = await fixture();
  let starts = 0;
  f.core.sessionStatus = {
    start: async () => {
      starts++;
    },
    reconcile: async () => {},
    card: () => ({ posted: async () => {}, release: async () => {} }),
  };
  f.core.engageRun = true;
  f.core.holdRun("r1");
  try {
    const incoming = f.app.emitMessage({ channel: "D1", channel_type: "im", user: "U1", text: "hello", ts: "701.1" });
    await settle(() => f.core.polled.length === 1);
    f.core.finishRun({ status: "ok", reply: "hello back" });
    await incoming;
    assert.equal(starts, 0);
    assert.ok(f.client.posts.some((post) => post.text === "hello back" && !post.thread_ts));
  } finally {
    await f.stop();
  }
});

test("own task-card status events never enter the mirror, but ordinary bot edits remain", async () => {
  const f = await fixture();
  const status = {
    user: "UBOT",
    bot_id: "BBOT",
    text: "Working",
    ts: "200.1",
    blocks: [{ type: "task_card", task_id: "qm_status:test", title: "Working", status: "in_progress" }],
  };
  try {
    await f.app.emitMessage({ channel: "C1", channel_type: "channel", ...status });
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_changed",
      message: { ...status, text: "Finished" },
      previous_message: status,
      ts: "200.2",
    });
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_deleted",
      previous_message: status,
      deleted_ts: status.ts,
      ts: "200.3",
    });
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      ...status,
      ts: "200.4",
      blocks: [
        {
          type: "task_card",
          task_id: "qm_status:test",
          title: "Reading Slack docs",
          status: "in_progress",
        },
      ],
    });
    assert.equal(
      f.core.ingests.flat().filter((event: any) => event.ts === status.ts || event.ts === "200.4").length,
      0,
    );
    assert.equal(f.core.turns.length, 0);
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      subtype: "message_changed",
      message: { user: "UBOT", bot_id: "BBOT", text: "Updated answer", ts: "201.1" },
      ts: "201.2",
    });
    assert.equal(f.core.ingests.flat().find((event: any) => event.ts === "201.1")?.text, "Updated answer");
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      user: "UBOT",
      bot_id: "BBOT",
      text: "ordinary malformed blocks",
      ts: "201.3",
      blocks: { unexpected: true },
    });
    assert.equal(f.core.ingests.flat().find((event: any) => event.ts === "201.3")?.text, "ordinary malformed blocks");
    await f.app.emitMessage({
      channel: "C1",
      channel_type: "channel",
      ...status,
      user: "U1",
      bot_id: undefined,
      ts: "202.1",
    });
    assert.ok(f.core.ingests.flat().some((event: any) => event.ts === "202.1"));
    const ack = { user: "UBOT", bot_id: "BBOT", text: "On it.", ts: "203.1", blocks: [{ type: "section" }] };
    const carrying = { ...ack, blocks: [...ack.blocks, ...status.blocks] };
    const changed = (message: object, previous_message: object, ts: string) =>
      f.app.emitMessage({
        channel: "C1",
        channel_type: "channel",
        subtype: "message_changed",
        message,
        previous_message,
        ts,
      });
    await changed(carrying, ack, "203.2");
    await changed(ack, carrying, "203.3");
    assert.equal(f.core.ingests.flat().filter((event: any) => event.ts === "203.1").length, 0);
    await changed({ ...carrying, text: "The answer." }, carrying, "203.4");
    assert.equal(f.core.ingests.flat().find((event: any) => event.ts === "203.1")?.text, "The answer.");
  } finally {
    await f.stop();
  }
});

test("bot join, thread stake, surface-context, and externalAccess gate external and guest rooms", async (t) => {
  const ask = async (f: Awaited<ReturnType<typeof fixture>>, id: string, query: Record<string, unknown>) => {
    f.core.contextListener!({ id, source: "slack", createdAt: Date.now(), status: "pending", query });
    await settle(() => f.core.fulfilled.has(id));
    return f.core.fulfilled.get(id);
  };
  const setup = async (opts?: Parameters<typeof fixture>[0]) => {
    const f = await fixture(opts);
    t.after(() => f.stop());
    f.client.usersById.set("UG1", { id: "UG1", team_id: "T1", is_ultra_restricted: true, name: "g1" });
    f.client.usersById.set("UG2", { id: "UG2", team_id: "T1", is_restricted: true, name: "g2" });
    for (const [id, g] of Object.entries({ CG1: "UG1", CG2: "UG2" })) {
      f.client.channelsById.set(id, { id, name: id, is_member: true, is_private: false });
      f.client.membersByChannel.set(id, ["U1", g, "UBOT"]);
    }
    const msg = { ts: "1.0", user: "U1", text: "secret", files: [{ id: "F1", name: "a.txt" }] };
    for (const ch of ["C1", "CX", "CG1", "CG2"]) f.client.messagesByChannel.set(ch, [msg]);
    return f;
  };
  const f = await setup();
  for (const ch of ["CX", "CG1", "CG2"])
    await f.app.emitEvent("member_joined_channel", { channel: ch, user: "UBOT", event_ts: ch });
  const del = (ch: string, ct: string, dts: string, ts: string) =>
    f.app.emitMessage({ channel: ch, channel_type: ct, subtype: "message_deleted", deleted_ts: dts, ts });
  await f.app.emitMessage({
    channel: "CG1",
    channel_type: "channel",
    user: "U1",
    text: "r",
    ts: "2.0",
    thread_ts: "1.0",
  });
  await del("CG1", "channel", "1.0", "2.1");
  await f.app.emitMessage({
    channel: "CX",
    channel_type: "channel",
    subtype: "message_changed",
    ts: "2.2",
    message: { subtype: "tombstone", ts: "1.0" },
  });
  const qs = [
    { channelId: "CG1" },
    { channelId: "CG2", file: { ts: "1.0" } },
    { channelId: "CG1", fileIds: ["F1"] },
    { conversationTarget: "CG1:1.0" },
  ];
  for (const [i, q] of qs.entries()) assert.match((await ask(f, `g${i}`, q)).error, /external participants or guests/);
  assert.deepEqual([f.core.remembered, f.core.ingests], [[], []]);
  f.client.membershipFailures.add("C1");
  assert.match((await ask(f, "err", { channelId: "C1" })).error, /missing conversations:read/);
  f.client.membershipFailures.delete("C1");
  const beforeC1 = f.client.membershipListings.get("C1") ?? 0;
  assert.equal((await ask(f, "ok", { channelId: "C1" })).result.messages.length, 1);
  assert.equal((f.client.membershipListings.get("C1") ?? 0) - beforeC1, 1);
  const mpim = (id: string, extra?: object) => ({
    id,
    name: "",
    is_member: true,
    is_private: true,
    is_mpim: true,
    ...extra,
  });
  f.client.channelsById.set("GM2", mpim("GM2", { is_ext_shared: true }));
  f.client.membersByChannel.set("GM2", ["U1", "UBOT"]);
  await f.app.emitMessage({ channel: "GM2", channel_type: "mpim", user: "U1", text: "ext-mpim", ts: "2.9" });
  await del("GM2", "mpim", "2.9", "2.91");
  assert.equal(f.core.ingests.length, 0);
  assert.match((await ask(f, "gm2-ext", { conversationTarget: "GM2" })).error, /external participants or guests/);
  f.client.channelsById.set("GM1", mpim("GM1"));
  f.client.membersByChannel.set("GM1", ["U1", "UBOT"]);
  await f.app.emitMessage({ channel: "GM1", channel_type: "mpim", user: "U1", text: "warm", ts: "3.0" });
  const ingestsAfterWarm = f.core.ingests.length;
  (f.core as any).readSurfaceMessages = async (c: string, o?: { at?: string }) =>
    f.core.ingests.flat().filter((e: any) => e.container === c && (!o?.at || e.ts === o.at));
  f.client.membersByChannel.set("GM1", ["U1", "UG1", "UBOT"]);
  await f.app.emitMessage({ channel: "GM1", channel_type: "mpim", subtype: "group_join", ts: "3.1" });
  await f.app.emitMessage({ channel: "GM1", channel_type: "mpim", user: "U1", text: "after-guest", ts: "3.2" });
  assert.equal(f.core.ingests.length, ingestsAfterWarm);
  f.client.membershipFailures.add("GM1");
  await del("GM1", "mpim", "3.0", "3.3");
  assert.ok(f.core.ingests.flat().some((e: any) => e.container === "GM1" && e.ts === "3.0" && e.deleted));
  await f.stop();
  const on = await setup({ externalParticipants: true });
  assert.match((await ask(on, "ext", { channelId: "CX" })).error, /externally shared/);
  assert.equal((await ask(on, "guest", { channelId: "CG1" })).result.messages.length, 1);
  await on.stop();
  const extCfg = { companyDomains: ["a.co"], companyTeamIds: ["T1"], serviceCredentials: [] };
  const ext = await setup({ externalAccess: extCfg });
  assert.equal(ext.core.contextSubscriptions, 1);
  assert.deepEqual((await ask(ext, "sync", { syncDirectory: true })).result, { messages: [] });
  for (const [i, q] of [
    { openGroup: { participants: ["U1", "U2"] } },
    { searchAll: "hi" },
    { channelId: "C1" },
    { conversationTarget: "D1" },
    { conversationTarget: "D1", file: { ts: "1.0" } },
    { conversationTarget: "D1", fileIds: ["F1"] },
  ].entries())
    assert.match((await ask(ext, `e${i}`, q)).error, /external Slack accounts/);
  await ext.app.emitEvent("member_joined_channel", { channel: "C1", user: "UBOT", event_ts: "je" });
  const hi = { channel: "C1", channel_type: "channel", user: "U1", text: "<@UBOT> hi", ts: "2.0" };
  await ext.app.emitEvent("app_mention", hi);
  assert.deepEqual([ext.core.remembered, ext.core.ingests], [[], []]);
});
