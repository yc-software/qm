import { randomUUID } from "node:crypto";
import { ApnsClient, ApnsError, Errors, Host, Notification } from "apns2";
import { canonicalPerson, personKey } from "../directory/person.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { errMessage } from "../util/errors.ts";
import { fitReplyNotice, type AddressedReplyNotice, type ReplyNotice } from "./reply-notifications.ts";

export type ApnsEnvironment = keyof typeof Host;
export const APNS_ENVIRONMENTS = Object.keys(Host) as ApnsEnvironment[];

export interface ApnsDeviceRecord {
  principalId: string;
  token: string;
  topic: string;
  environment: ApnsEnvironment;
  workspace?: string;
  updatedAt: number;
}

export interface WebActivityRecord {
  principalId: string;
  at: number;
}

export interface ApnsKey {
  keyId: string;
  teamId: string;
  privateKey: string;
}

export type ApnsSender = Pick<ApnsClient, "send">;

export interface ApnsPush {
  register(principalId: string, device: Omit<ApnsDeviceRecord, "principalId" | "updatedAt">): Promise<void>;
  unregister(principalId: string, token: string): Promise<void>;
  markWebActive(principalId: string): Promise<void>;
  send(notices: readonly AddressedReplyNotice[]): Promise<void>;
  releaseDue(): Promise<void>;
}

const APNS_PAYLOAD_LIMIT_BYTES = 4096;
export const WEB_ACTIVE_QUIET_MS = 10 * 60_000;
const DEAD_TOKEN_REASONS = new Set<string>([Errors.badDeviceToken, Errors.deviceTokenNotForTopic, Errors.unregistered]);

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function apnsNotification(device: ApnsDeviceRecord, threadRef: string, notice: ReplyNotice): Notification {
  const build = (fitted: ReplyNotice) =>
    new Notification(device.token, {
      alert: { title: fitted.title, body: fitted.body },
      sound: "default",
      threadId: fitted.sessionId,
      topic: device.topic,
      data: { sessionId: fitted.sessionId, threadRef, ...(device.workspace ? { workspace: device.workspace } : {}) },
    });
  const empty = { ...notice, body: "" };
  const envelope = bytes(build(empty).buildApnsOptions()) - bytes(empty);
  return build(fitReplyNotice(notice, APNS_PAYLOAD_LIMIT_BYTES - envelope));
}

export function createApnsPush(deps: {
  devices: DurableMap<ApnsDeviceRecord>;
  activity: DurableMap<WebActivityRecord>;
  held: DurableMap<AddressedReplyNotice>;
  unread: (pairs: readonly { principalId: string; sessionId: string }[]) => Promise<boolean[]>;
  key: ApnsKey;
  senders?: Record<ApnsEnvironment, ApnsSender>;
  now?: () => number;
}): ApnsPush {
  const now = deps.now ?? Date.now;
  const client = (environment: ApnsEnvironment) =>
    new ApnsClient({
      team: deps.key.teamId,
      keyId: deps.key.keyId,
      signingKey: deps.key.privateKey,
      host: Host[environment],
    });
  const senders = deps.senders ?? { development: client("development"), production: client("production") };
  const deliver = async (device: ApnsDeviceRecord, threadRef: string, notice: ReplyNotice): Promise<void> => {
    try {
      await senders[device.environment].send(apnsNotification(device, threadRef, notice));
    } catch (error) {
      if (!(error instanceof ApnsError)) throw error;
      if (DEAD_TOKEN_REASONS.has(error.reason)) {
        console.warn(
          `[apns] forgetting device ${device.token.slice(0, 8)}… of ${device.principalId} (${device.environment}, topic ${device.topic}): ${error.statusCode} ${error.reason}`,
        );
        await deps.devices.deleteIf(device.token, (stored) => stored.token === device.token);
        return;
      }
      throw new Error(
        `APNs ${device.environment} answered ${error.statusCode} for topic ${device.topic}: ${error.reason}`,
        { cause: error },
      );
    }
  };
  const activeSince = async (principalIds: readonly string[], since: number): Promise<Set<string>> =>
    new Set(
      (await deps.activity.getMany([...new Set(principalIds.map(personKey))]))
        .filter((active) => active.at > since)
        .map((active) => personKey(active.principalId)),
    );
  const devicesOf = (notices: readonly AddressedReplyNotice[]): Promise<ApnsDeviceRecord[]> =>
    deps.devices.select({
      where: {
        field: "principalId",
        anyOfFold: [...new Set(notices.map(({ principalId }) => personKey(principalId)))],
      },
    });
  const deliverAll = async (
    notices: readonly AddressedReplyNotice[],
    known?: readonly ApnsDeviceRecord[],
  ): Promise<void> => {
    if (!notices.length) return;
    const devices = known ?? (await devicesOf(notices));
    const sends = devices.flatMap((device) =>
      notices
        .filter(({ principalId }) => personKey(principalId) === personKey(device.principalId))
        .map(({ threadRef, notice }) => deliver(device, threadRef, notice)),
    );
    const failures = (await Promise.allSettled(sends)).flatMap((r) =>
      r.status === "rejected" ? [r.reason as unknown] : [],
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        `APNs failed for ${failures.length} of ${sends.length} deliveries; first: ${errMessage(failures[0])}`,
      );
  };
  return {
    async register(principalId, { token, topic, environment, workspace }) {
      await deps.devices.put(token, {
        principalId: canonicalPerson(principalId),
        token,
        topic,
        environment,
        ...(workspace ? { workspace } : {}),
        updatedAt: now(),
      });
    },
    async unregister(principalId, token) {
      const owner = personKey(principalId);
      await deps.devices.deleteIf(token, (stored) => personKey(stored.principalId) === owner);
    },
    async markWebActive(principalId) {
      await deps.activity.put(personKey(principalId), { principalId: canonicalPerson(principalId), at: now() });
    },
    async send(notices) {
      if (!notices.length) return;
      const devices = await devicesOf(notices);
      const owners = new Set(devices.map((device) => personKey(device.principalId)));
      const reachable = notices.filter(({ principalId }) => owners.has(personKey(principalId)));
      if (!reachable.length) return;
      const active = await activeSince(
        reachable.map(({ principalId }) => principalId),
        now() - WEB_ACTIVE_QUIET_MS,
      );
      await deps.held.mutateMany(
        reachable
          .filter((n) => n.highSignal && active.has(personKey(n.principalId)))
          .map((n) => ({ id: randomUUID(), apply: () => ({ ...n, principalId: canonicalPerson(n.principalId) }) })),
      );
      await deliverAll(
        reachable.filter(({ principalId }) => !active.has(personKey(principalId))),
        devices,
      );
    },
    async releaseDue() {
      const waiting = await deps.held.entries();
      if (!waiting.length) return;
      const active = await activeSince(
        waiting.map(([, held]) => held.principalId),
        now() - WEB_ACTIVE_QUIET_MS,
      );
      const due = waiting.filter(([, held]) => !active.has(personKey(held.principalId)));
      if (!due.length) return;
      const unread = await deps.unread(
        due.map(([, { principalId, notice }]) => ({ principalId, sessionId: notice.sessionId })),
      );
      try {
        await deliverAll(due.flatMap(([, held], i) => (unread[i] ? [held] : [])));
      } finally {
        await deps.held.deleteMany(due.map(([id]) => id));
      }
    },
  };
}
