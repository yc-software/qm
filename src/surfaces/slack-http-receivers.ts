import type { App as BoltApp, Receiver } from "@slack/bolt";
import { isValidSlackRequest } from "@slack/bolt";
import {
  createDeferredEnvelopeAck,
  describeEnvelope,
  envelopeStageFor,
  isGatedEnvelope,
} from "../slack/deferred-ack.ts";
import { PayloadTooLargeError, readRawBody, sendJson } from "../api/http.ts";
import type { EnvelopeStaging } from "../slack/envelope-staging.ts";
import { errMessage, swallow } from "../util/errors.ts";
import type { SlackInstallationStore } from "./slack-installation.ts";
import { type createWorkspacePolicy, isActiveConnected, workspaceEventError } from "./slack-workspace.ts";

export const BASE_TARGET = "base";

function parseSlackPayload(rawBody: string, contentType: string): Record<string, unknown> {
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawBody);
    const payload = params.get("payload");
    if (payload) return JSON.parse(payload) as Record<string, unknown>;
    return Object.fromEntries(params.entries());
  }
  return JSON.parse(rawBody) as Record<string, unknown>;
}

export function createSlackHttpReceivers(
  pendingVerifications: ReadonlySet<string>,
  personaRecord: ReturnType<typeof createWorkspacePolicy>["personaRecord"],
  signingSecretFor: (personaId?: string) => Promise<string | undefined>,
): Pick<SlackInstallationStore, "receiver" | "handleHttpEvent"> {
  type ActiveReceiver = {
    app: BoltApp;
    signingSecret: string;
    staging?: EnvelopeStaging;
    version?: string;
    lastRejection?: string;
  };
  const activeReceivers = new Map<string, ActiveReceiver>();

  return {
    receiver(target, signingSecret, staging, version) {
      let instance: ActiveReceiver | undefined;
      return {
        init(app) {
          instance = { app, signingSecret, staging, version };
        },
        async start() {
          if (instance) activeReceivers.set(target, instance);
        },
        async stop() {
          if (instance && activeReceivers.get(target) === instance) activeReceivers.delete(target);
        },
      } as Receiver;
    },

    async handleHttpEvent(target, req, res, source) {
      let rawBody: string;
      try {
        rawBody = await readRawBody(req);
      } catch (error) {
        if (!(error instanceof PayloadTooLargeError)) throw error;
        return sendJson(res, 413, { error: "payload_too_large" });
      }
      const contentType = String(req.headers["content-type"] ?? "");
      let payload: Record<string, unknown>;
      try {
        payload = parseSlackPayload(rawBody, contentType);
      } catch (error) {
        return sendJson(res, 400, { error: "invalid_payload", message: errMessage(error) });
      }
      if (payload.type === "url_verification" && typeof payload.challenge === "string") {
        if (pendingVerifications.has(target)) {
          return sendJson(res, 200, { challenge: payload.challenge });
        }
      }
      const active = activeReceivers.get(target);
      const signingSecret =
        active?.signingSecret ?? (await signingSecretFor(target === BASE_TARGET ? undefined : target));
      if (!signingSecret) return sendJson(res, 404, { error: "not_configured" });
      const tsHeader = req.headers["x-slack-request-timestamp"];
      const sigHeader = req.headers["x-slack-signature"];
      if (
        typeof tsHeader !== "string" ||
        typeof sigHeader !== "string" ||
        !isValidSlackRequest({
          signingSecret,
          body: rawBody,
          headers: {
            "x-slack-signature": sigHeader,
            "x-slack-request-timestamp": Number(tsHeader),
          },
        })
      ) {
        return sendJson(res, 401, { error: "invalid_signature" });
      }
      if (payload.type === "url_verification" && typeof payload.challenge === "string") {
        return sendJson(res, 200, { challenge: payload.challenge });
      }
      if (!active) return sendJson(res, 503, { error: "slack_app_not_ready" });
      if (target !== BASE_TARGET) {
        const reject = (error: string, status = 403, reason = error) => {
          if (active.lastRejection !== reason) console.warn(`[slack] persona=${target} rejected event: ${reason}`);
          active.lastRejection = reason;
          return sendJson(res, status, { error });
        };
        const { record, reason } = await personaRecord(target, source, "event");
        if (!isActiveConnected(record))
          return reject(reason ?? "unbound_persona", reason === "workspace_unverified" ? 503 : 403);
        const error = workspaceEventError(record, active.version, payload);
        if (error) return error === "stale_receiver" ? reject(error, 503) : reject("invalid_workspace", 403, error);
        delete active.lastRejection;
      }
      const retryNumHeader = req.headers["x-slack-retry-num"];
      const retryNum = typeof retryNumHeader === "string" && retryNumHeader !== "" ? Number(retryNumHeader) : undefined;
      const retryReason =
        typeof req.headers["x-slack-retry-reason"] === "string" ? req.headers["x-slack-retry-reason"] : undefined;
      await new Promise<void>((resolve) => {
        let replied = false;
        const respond = (status: number, body: unknown): void => {
          if (replied) return;
          replied = true;
          if (typeof body === "string") {
            res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
            res.end(body);
          } else {
            sendJson(res, status, body ?? {});
          }
          resolve();
        };
        const { ack, gate } = createDeferredEnvelopeAck(async (ackPayload) => respond(200, ackPayload ?? {}), {
          gated: isGatedEnvelope(payload),
          label: describeEnvelope(payload),
          onWithhold: () => respond(503, { error: "not_persisted" }),
          ...envelopeStageFor(active.staging, payload),
        });
        void active.app
          .processEvent({
            body: payload,
            ack,
            ...(retryNum !== undefined && Number.isFinite(retryNum) ? { retryNum } : {}),
            ...(retryReason ? { retryReason } : {}),
            customProperties: { ackGate: gate },
          })
          .then(
            () => gate.persisted(),
            (e: unknown) => {
              swallow("slack-http: process event", e);
              gate.failed("delivery failed");
            },
          );
      });
    },
  };
}
