import type { z } from "zod";
import { ProviderTurnError } from "../core/turn-error.ts";
import { ChatCompletionError } from "../model/chat-completion.ts";
import { SELECTABLE_BASE_MODELS } from "../model/pi-models.ts";
import { hashId } from "../util/crypto.ts";
import { errorCategory } from "../util/errors.ts";
import { InvalidDecision } from "./merge-choices.ts";
import { ReviewTooLarge } from "./service.ts";

export function judgeLabel(id: string) {
  return SELECTABLE_BASE_MODELS.find((m) => m.id === id)?.id ?? `route:${hashId([id])}`;
}
const projectRoot = new URL("../../", import.meta.url).href;
const transportCodes = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function failureReason(error: unknown, message: string) {
  if (error instanceof ReviewTooLarge || error instanceof InvalidDecision) return error.message;
  if (error instanceof ProviderTurnError) return `provider ${error.code} retryable=${error.retryable}`;
  if (error instanceof ChatCompletionError) {
    const { failure } = error;
    if (typeof failure !== "object") return `completion ${failure ?? "invalid_request"}`;
    const { status, code, parameter, reason } = failure;
    return ["completion", status && `upstream HTTP ${status}`, code, parameter, reason].filter(Boolean).join(" ");
  }
  const status = Number(message.slice(0, 3));
  if (message[3] === ":" && Number.isInteger(status) && status >= 400 && status < 600)
    return status === 429 ? "HTTP 429 rate limit exceeded" : `HTTP ${status}`;
  return ["fetch failed", "socket hang up", "request timed out"].find((label) => message.startsWith(label)) ?? "";
}

function judgeFailure(error: unknown) {
  const detail = error instanceof Error ? error.message : error;
  const message = typeof detail === "string" ? detail : "";
  const stack = error instanceof Error ? error.stack : undefined;
  const frames = ((message.includes("\n") ? stack?.replace(message, "") : stack) ?? "").split("\n").flatMap((line) => {
    if (!line.startsWith("    at ") || !line.includes(projectRoot)) return [];
    const [path, row, column] = line
      .slice(line.indexOf(projectRoot) + projectRoot.length)
      .split(")")[0]!
      .split(":");
    if (!path?.endsWith(".ts") || !Number.isSafeInteger(Number(row)) || !Number.isSafeInteger(Number(column)))
      return [];
    const name = path.split("/").at(-1)!;
    if (![...name].every((c) => "abcdefghijklmnopqrstuvwxyz0123456789.-_".includes(c))) return [];
    return `${name}:${Number(row)}:${Number(column)}`;
  });
  const status = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
  const http =
    typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600 ? ` HTTP ${status}` : "";
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const transport = typeof code === "string" && transportCodes.has(code) ? ` ${code}` : "";
  return `${errorCategory(error)}${http}${transport}: ${failureReason(error, message)} (${message.length} chars) id ${hashId([stack ?? message])} ${frames.join(" ")}`;
}

export function judgeFailureChain(error: unknown) {
  const causes = new Set([error]);
  for (const cause of causes) {
    if (cause instanceof Error && cause.cause != null) causes.add(cause.cause);
    if (cause instanceof AggregateError && Array.isArray(cause.errors))
      for (const nested of cause.errors) causes.add(nested);
  }
  return [...causes].map(judgeFailure).join(" <- ");
}

export function decisionEvidence(schema: z.ZodObject, parsed: Record<string, unknown> | undefined, reply: string) {
  if (!parsed) return "invalid-json";
  const result = schema.strict().safeParse(parsed);
  const issues = new Set(
    result.error?.issues.map(
      ({ path: [field], code }) =>
        `${typeof field === "string" && Object.hasOwn(schema.shape, field) ? field : "root"}:${code}`,
    ),
  );
  const details = [...issues];
  for (const field of Object.keys(schema.shape)) {
    const value = parsed[field];
    if (value === undefined) continue;
    if (Array.isArray(value)) details.push(`${field}:${value.length} items`);
    else if (typeof value === "string" && ["action", "operation", "checks", "acceptance", "closing"].includes(field)) {
      const relation = reply.includes(value) ? "literal" : "absent";
      const match = value.trim() ? relation : "blank";
      details.push(`${field}:${value.length} chars, ${match}`);
    } else if (value && typeof value === "object") {
      const entries = field === "subject" && "quote" in value ? [value.quote] : Object.values(value);
      if (field === "roles") {
        details.push(`roles:${entries.length} entries`);
        continue;
      }
      const citations = entries
        .flatMap((entry) =>
          field === "exclusions" && entry && typeof entry === "object" ? Object.values(entry) : [entry],
        )
        .filter((v) => typeof v === "string");
      details.push(`${field}:${citations.filter((s) => reply.includes(s)).length}/${citations.length} literal`);
    } else details.push(`${field}:${value === null ? "null" : typeof value}`);
  }
  return details.join("; ");
}
