import { createHash, randomBytes } from "node:crypto";
import { samePerson } from "../directory/person.ts";
import { isDrivePath, type DriveStore } from "../drive/drive-store.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Session } from "../types.ts";
import type {
  BotConnectionStore,
  ConfirmAction,
  ConnectionState,
  DrivePin,
  HoldReason,
  LockedConnection,
  ReplyRule,
  ReplySource,
} from "./connection-store.ts";
import { audienceCleared } from "./exchange-runner.ts";
import { audienceLabel, ownsRoom, type BotRoom, type BotRooms } from "./rooms.ts";

const SHEET_TTL_MS = 10 * 60_000;
const SHEET_FILES = 200;

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

interface SheetBase {
  id: string;
  nonce: string;
  sourceBot: string;
  targetBot: string;
  sourceTeam: string | null;
  audience: number;
}

export type ConfirmSheet =
  | (SheetBase & { action: "send"; question: string; targetOwner: string | null; starts: boolean })
  | (SheetBase & {
      action: "connect";
      requester: string;
      state: ConnectionState;
      replyRule: ReplyRule;
      question: string | null;
      files: Array<DrivePin & { size: number; shared: "current" | "changed" | null }>;
      moreFiles: boolean;
    })
  | (SheetBase & {
      action: "release";
      asker: string;
      question: string;
      draft: string;
      sources: ReplySource[];
      holdReason: HoldReason | null;
    })
  | { action: "moved"; to: string };

export type ConfirmOutcome =
  | { status: "done"; action: ConfirmAction; decision: string; message: string; advance: boolean }
  | { status: "expired" | "changed" | "invalid"; message: string; back?: string };

export interface ConfirmationDeps {
  store: BotConnectionStore;
  rooms: BotRooms;
  drive?: Pick<DriveStore, "list">;
  mayWrite(principalId: string, root: Session): Promise<boolean>;
  nameOf(principalId: string): Promise<string>;
}

const EXPIRED: ConfirmOutcome = {
  status: "expired",
  message: "This request was already used or is no longer open. Open it again from Connected bots.",
};

const sheetPath = (id: string): string => `/confirm/${encodeURIComponent(id)}`;

function pinOf(value: string): DrivePin[] {
  const cut = value.indexOf(":");
  const seq = Number(value.slice(0, cut));
  const path = value.slice(cut + 1);
  return cut > 0 && Number.isSafeInteger(seq) && seq > 0 && isDrivePath(path) ? [{ path, seq }] : [];
}

export function createConfirmations(deps: ConfirmationDeps) {
  const { store, rooms } = deps;

  async function located(tenant: Tenant, id: string) {
    const exchange = id.startsWith("bx_") ? await store.exchange(tenant, id) : null;
    const connection = await store.connection(tenant, exchange?.connectionId ?? id);
    if (!connection || (!exchange && connection.id !== id)) return null;
    const [source, target] = await Promise.all([rooms.of(connection.sourceRootId), rooms.of(connection.targetRootId)]);
    return source && target ? { exchange, connection, source, target } : null;
  }

  const startsConnection = (state: ConnectionState): boolean => state === "proposed" || state === "ended";
  const openToOwner = (state: ConnectionState): boolean =>
    state === "requested" || state === "paused" || state === "active";

  async function send(
    locked: LockedConnection,
    id: string,
    principalId: string,
    form: URLSearchParams,
    source: BotRoom,
    target: BotRoom,
  ): Promise<ConfirmOutcome> {
    const exchange = await locked.exchange(id);
    const mine = exchange?.state === "proposed" && samePerson(exchange.asker, principalId);
    if (!mine || !(await deps.mayWrite(principalId, source.root))) return EXPIRED;
    const done = { status: "done", action: "send" } as const;
    if (form.get("decision") !== "send") {
      await locked.drop(id);
      return { ...done, decision: "cancel", advance: false, message: "Not sent. Nothing left your team." };
    }
    const starts = startsConnection(locked.connection.state);
    if (starts && !ownsRoom(source, principalId)) return EXPIRED;
    if (starts)
      await locked.update({ state: "requested", audienceHash: source.audienceHash, requestedBy: principalId });
    await locked.settle(id, ["proposed"], { state: "waiting" });
    return {
      ...done,
      decision: "send",
      advance: true,
      message:
        locked.connection.state === "active"
          ? `Sent to ${target.botName}. The answer appears in ${source.botName}'s chat.`
          : `Sent. ${target.botName}'s owner has to approve before it answers.`,
    };
  }

  async function connect(
    locked: LockedConnection,
    principalId: string,
    form: URLSearchParams,
    source: BotRoom,
    target: BotRoom,
  ): Promise<ConfirmOutcome> {
    if (!ownsRoom(target, principalId) || !openToOwner(locked.connection.state)) return EXPIRED;
    const done = { status: "done", action: "connect" } as const;
    if (form.get("decision") !== "connect") {
      await locked.update({ state: "ended", approvedBy: null, pins: [] });
      await locked.cancelOpen();
      return {
        ...done,
        decision: "decline",
        advance: false,
        message: `${source.botName} is not connected to ${target.botName}. Open questions were closed without an answer.`,
      };
    }
    const replyRule: ReplyRule = form.get("rule") === "auto" ? "auto" : "ask";
    const pins = replyRule === "auto" ? form.getAll("pin").flatMap(pinOf) : [];
    const back = sheetPath(locked.connection.id);
    if (replyRule === "auto" && !pins.length)
      return {
        status: "invalid",
        back,
        message: "Choose at least one file for Auto-reply, or pick Ask me before replying. Nothing changed.",
      };
    if ((await locked.changedPins(pins)).length)
      return {
        status: "changed",
        back,
        message: "A file changed while you were deciding. Nothing changed; review it again.",
      };
    await locked.update({
      state: "active",
      replyRule,
      pins,
      audienceHash: source.audienceHash,
      approvedBy: principalId,
    });
    return {
      ...done,
      decision: "connect",
      advance: true,
      message:
        replyRule === "auto"
          ? `Connected. ${target.botName} answers ${source.botName} from the files you chose and asks you about anything else.`
          : `Connected. ${target.botName} drafts each reply to ${source.botName} and asks you before it is sent.`,
    };
  }

  async function release(
    locked: LockedConnection,
    id: string,
    principalId: string,
    form: URLSearchParams,
    source: BotRoom,
    target: BotRoom,
  ): Promise<ConfirmOutcome> {
    const exchange = await locked.exchange(id);
    if (exchange?.state !== "held" || !ownsRoom(target, principalId)) return EXPIRED;
    const done = { status: "done", action: "release" } as const;
    if (form.get("decision") !== "release") {
      await locked.settle(id, ["held"], { state: "declined", closedAt: Date.now() });
      return {
        ...done,
        decision: "decline",
        advance: false,
        message: `Reply not sent. ${source.botName} stays connected for other questions.`,
      };
    }
    const reply = (form.get("reply") ?? "").trim();
    if (!reply) return { status: "invalid", back: sheetPath(id), message: "Write the reply first. Nothing was sent." };
    if (locked.connection.state !== "active" || !audienceCleared(locked.connection, source, target, false)) {
      if (locked.connection.state === "active") await locked.update({ state: "paused" });
      return {
        status: "changed",
        back: sheetPath(locked.connection.id),
        message: "Not sent. The people who would read this reply changed, so review the connection first.",
      };
    }
    await locked.settle(id, ["held"], { state: "released", reply, releasedBy: principalId, closedAt: Date.now() });
    return {
      ...done,
      decision: "release",
      advance: true,
      message: `Reply sent to ${source.botName}. ${audienceLabel(source)} can read it, and it cannot be unsent.`,
    };
  }

  return {
    async sheet(tenant: Tenant, principalId: string, id: string): Promise<ConfirmSheet | null> {
      const found = await located(tenant, id);
      if (!found) return null;
      const { exchange, connection, source, target } = found;
      const cleared = connection.state === "active" && audienceCleared(connection, source, target, false);
      let action: ConfirmAction | null = null;
      if (exchange?.state === "proposed" && samePerson(exchange.asker, principalId)) {
        const allowed = !startsConnection(connection.state) || ownsRoom(source, principalId);
        if (allowed && (await deps.mayWrite(principalId, source.root))) action = "send";
      } else if (exchange?.state === "held" && ownsRoom(target, principalId)) {
        if (!cleared) return { action: "moved", to: sheetPath(connection.id) };
        action = "release";
      } else if (!exchange && ownsRoom(target, principalId) && openToOwner(connection.state)) action = "connect";
      if (!action) return null;
      const nonce = randomBytes(32).toString("base64url");
      await store.mint(tenant, {
        target: id,
        requester: principalId,
        action,
        scopeVersion: connection.version,
        audienceHash: source.audienceHash,
        nonceHash: sha256Hex(nonce),
        expiresAt: Date.now() + SHEET_TTL_MS,
      });
      const base: SheetBase = {
        id,
        nonce,
        sourceBot: source.botName,
        targetBot: target.botName,
        sourceTeam: source.teamName,
        audience: source.readers.length,
      };
      if (action === "send")
        return {
          ...base,
          action,
          question: exchange!.question,
          targetOwner: target.ownerId ? await deps.nameOf(target.ownerId) : null,
          starts: startsConnection(connection.state),
        };
      if (action === "release")
        return {
          ...base,
          action,
          asker: await deps.nameOf(exchange!.asker),
          question: exchange!.question,
          draft: exchange!.draft ?? "",
          sources: exchange!.sources,
          holdReason: exchange!.holdReason ?? null,
        };
      const heads = (await deps.drive?.list(tenant, target.root.id, { limit: SHEET_FILES + 1 })) ?? [];
      const pinned = new Map(connection.pins.map((pin) => [pin.path, pin.seq]));
      const waiting = (await store.exchangesOf(tenant, [connection.id], SHEET_FILES)).filter(
        (asked) => asked.state === "waiting",
      );
      return {
        ...base,
        action,
        requester: await deps.nameOf(connection.requestedBy),
        state: connection.state,
        replyRule: connection.replyRule,
        question: waiting.at(-1)?.question ?? null,
        files: heads.slice(0, SHEET_FILES).map((head) => {
          const shared = pinned.get(head.path);
          let status: "current" | "changed" | null = null;
          if (shared !== undefined) status = shared === head.seq ? "current" : "changed";
          return { path: head.path, seq: head.seq, size: head.size, shared: status };
        }),
        moreFiles: heads.length > SHEET_FILES,
      };
    },

    async commit(tenant: Tenant, principalId: string, id: string, form: URLSearchParams): Promise<ConfirmOutcome> {
      const found = await located(tenant, id);
      const nonce = form.get("nonce") ?? "";
      if (!found || !nonce) return EXPIRED;
      const outcome = await store.locked(tenant, found.connection.id, async (locked) => {
        const spent = await locked.consume(id, principalId, sha256Hex(nonce));
        if (!spent || spent.expiresAt < Date.now()) return EXPIRED;
        const [source, target] = await Promise.all([
          rooms.of(locked.connection.sourceRootId),
          rooms.of(locked.connection.targetRootId),
        ]);
        if (!source || !target) return EXPIRED;
        if (spent.scopeVersion !== locked.connection.version || spent.audienceHash !== source.audienceHash)
          return {
            status: "changed",
            back: sheetPath(id),
            message:
              "Something about this connection changed after the page loaded. Nothing was done; review it again.",
          } satisfies ConfirmOutcome;
        if (spent.action === "send") return send(locked, id, principalId, form, source, target);
        if (spent.action === "connect") return connect(locked, principalId, form, source, target);
        return release(locked, id, principalId, form, source, target);
      });
      return outcome ?? EXPIRED;
    },
  };
}
