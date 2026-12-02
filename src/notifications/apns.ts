import { importPKCS8, SignJWT } from "jose";
import { Agent, fetch as undiciFetch } from "undici";
import { canonicalPerson, foldPrincipalId } from "../directory/person.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { errMessage } from "../util/errors.ts";
import { fitReplyNotice, type AddressedReplyNotice, type ReplyNotice } from "./reply-notifications.ts";

export const APNS_ENVIRONMENTS = ["sandbox", "production"] as const;
export type ApnsEnvironment = (typeof APNS_ENVIRONMENTS)[number];

export interface ApnsDeviceRecord {
  principalId: string;
  token: string;
  topic: string;
  environment: ApnsEnvironment;
  updatedAt: number;
}

export interface ApnsKey {
  keyId: string;
  teamId: string;
  privateKey: string;
}

export type ApnsFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

export interface ApnsPush {
  register(principalId: string, device: Pick<ApnsDeviceRecord, "token" | "topic" | "environment">): Promise<void>;
  unregister(principalId: string, token: string): Promise<void>;
  send(notices: readonly AddressedReplyNotice[]): Promise<void>;
}

const HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};
const PAYLOAD_MAX_BYTES = 4096;
const PROVIDER_TOKEN_REFRESH_MS = 50 * 60_000;
const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

const personKey = (principalId: string): string => foldPrincipalId(canonicalPerson(principalId));
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function apnsPayload(threadRef: string, notice: ReplyNotice): string {
  const build = (fitted: ReplyNotice) => ({
    aps: { alert: { title: fitted.title, body: fitted.body }, sound: "default", "thread-id": fitted.sessionId },
    sessionId: fitted.sessionId,
    threadRef,
  });
  const empty = { ...notice, body: "" };
  const fitted = fitReplyNotice(notice, PAYLOAD_MAX_BYTES - (bytes(build(empty)) - bytes(empty)));
  return JSON.stringify(build(fitted));
}

export function isApnsToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.from(value, "hex").toString("hex") === value;
}

export function createApnsPush(deps: {
  devices: DurableMap<ApnsDeviceRecord>;
  key: ApnsKey;
  fetch?: ApnsFetch;
}): ApnsPush {
  const post: ApnsFetch =
    deps.fetch ??
    (() => {
      const dispatcher = new Agent({ allowH2: true });
      return (url, init) => undiciFetch(url, { ...init, dispatcher });
    })();
  let providerToken: { jwt: string; at: number } | undefined;
  const bearer = async (): Promise<string> => {
    if (providerToken && Date.now() - providerToken.at < PROVIDER_TOKEN_REFRESH_MS) return providerToken.jwt;
    const at = Date.now();
    const jwt = await new SignJWT({ iss: deps.key.teamId, iat: Math.floor(at / 1000) })
      .setProtectedHeader({ alg: "ES256", kid: deps.key.keyId })
      .sign(await importPKCS8(deps.key.privateKey, "ES256"));
    providerToken = { jwt, at };
    return jwt;
  };
  const deliver = async (device: ApnsDeviceRecord, payload: string): Promise<void> => {
    const res = await post(`${HOSTS[device.environment]}/3/device/${device.token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${await bearer()}`,
        "apns-topic": device.topic,
        "apns-push-type": "alert",
        "content-type": "application/json",
      },
      body: payload,
    });
    if (res.ok) return;
    const text = await res.text();
    const reason = (() => {
      try {
        return (JSON.parse(text) as { reason?: string }).reason ?? text;
      } catch {
        return text;
      }
    })();
    if (DEAD_TOKEN_REASONS.has(reason)) {
      await deps.devices.deleteIf(device.token, (stored) => stored.token === device.token);
      return;
    }
    if (res.status === 403) providerToken = undefined;
    throw new Error(`APNs ${device.environment} answered ${res.status} for topic ${device.topic}: ${reason}`);
  };
  return {
    async register(principalId, { token, topic, environment }) {
      await deps.devices.put(token, {
        principalId: canonicalPerson(principalId),
        token,
        topic,
        environment,
        updatedAt: Date.now(),
      });
    },
    async unregister(principalId, token) {
      const owner = personKey(principalId);
      await deps.devices.deleteIf(token, (stored) => personKey(stored.principalId) === owner);
    },
    async send(notices) {
      const payloads = new Map<string, string[]>();
      for (const { principalId, threadRef, notice } of notices) {
        const owner = personKey(principalId);
        payloads.set(owner, [...(payloads.get(owner) ?? []), apnsPayload(threadRef, notice)]);
      }
      if (!payloads.size) return;
      const devices = await deps.devices.select({ where: { field: "principalId", anyOfFold: [...payloads.keys()] } });
      const sends = devices.flatMap((device) =>
        (payloads.get(personKey(device.principalId)) ?? []).map((payload) => deliver(device, payload)),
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
