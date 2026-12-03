import { ApnsClient, ApnsError, Errors, Host, Notification } from "apns2";
import { canonicalPerson, foldPrincipalId } from "../directory/person.ts";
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
  register(principalId: string, device: Pick<ApnsDeviceRecord, "token" | "topic" | "environment">): Promise<void>;
  unregister(principalId: string, token: string): Promise<void>;
  markWebActive(principalId: string): Promise<void>;
  send(notices: readonly AddressedReplyNotice[]): Promise<void>;
}

const APNS_PAYLOAD_LIMIT_BYTES = 4096;
export const WEB_ACTIVE_QUIET_MS = 2 * 60_000;
const DEAD_TOKEN_REASONS = new Set<string>([Errors.badDeviceToken, Errors.deviceTokenNotForTopic, Errors.unregistered]);

const personKey = (principalId: string): string => foldPrincipalId(canonicalPerson(principalId));
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function apnsNotification(device: ApnsDeviceRecord, threadRef: string, notice: ReplyNotice): Notification {
  const build = (fitted: ReplyNotice) =>
    new Notification(device.token, {
      alert: { title: fitted.title, body: fitted.body },
      sound: "default",
      threadId: fitted.sessionId,
      topic: device.topic,
      data: { sessionId: fitted.sessionId, threadRef },
    });
  const empty = { ...notice, body: "" };
  const envelope = bytes(build(empty).buildApnsOptions()) - bytes(empty);
  return build(fitReplyNotice(notice, APNS_PAYLOAD_LIMIT_BYTES - envelope));
}

export function createApnsPush(deps: {
  devices: DurableMap<ApnsDeviceRecord>;
  activity: DurableMap<WebActivityRecord>;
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
  return {
    async register(principalId, { token, topic, environment }) {
      await deps.devices.put(token, {
        principalId: canonicalPerson(principalId),
        token,
        topic,
        environment,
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
      const byPerson = new Map<string, { threadRef: string; notice: ReplyNotice }[]>();
      for (const { principalId, threadRef, notice } of notices) {
        const owner = personKey(principalId);
        byPerson.set(owner, [...(byPerson.get(owner) ?? []), { threadRef, notice }]);
      }
      const quietSince = now() - WEB_ACTIVE_QUIET_MS;
      for (const active of await deps.activity.getMany([...byPerson.keys()]))
        if (active.at > quietSince) byPerson.delete(personKey(active.principalId));
      if (!byPerson.size) return;
      const devices = await deps.devices.select({ where: { field: "principalId", anyOfFold: [...byPerson.keys()] } });
      const sends = devices.flatMap((device) =>
        (byPerson.get(personKey(device.principalId)) ?? []).map(({ threadRef, notice }) =>
          deliver(device, threadRef, notice),
        ),
      );
      const failures = (await Promise.allSettled(sends)).flatMap((r) =>
        r.status === "rejected" ? [r.reason as unknown] : [],
      );
      if (failures.length)
        throw new AggregateError(
          failures,
          `APNs failed for ${failures.length} of ${sends.length} deliveries; first: ${errMessage(failures[0])}`,
        );
    },
  };
}
