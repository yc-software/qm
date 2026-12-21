import { REVIEW_GATE_ENV } from "../sandbox/review-gate.ts";

const NON_SECRET_ENV_KEYS = new Set([
  "AGENT_API_URL",
  "MODEL_GATEWAY_URL",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "BROWSE_LAB_MAX_STEPS",
  "BROWSE_LAB_MODEL",
  "BROWSE_LAB_BASE_URL",
  "BROWSE_LAB_MODEL_PROVIDER",
  "PYTHONUNBUFFERED",
  "NO_PROXY",
  "no_proxy",
  "GIT_HTTP_PROXY_AUTHMETHOD",
  "NODE_USE_ENV_PROXY",
]);

const nonSecret = (key: string, value: string) =>
  NON_SECRET_ENV_KEYS.has(key) || Object.entries(REVIEW_GATE_ENV).some(([k, v]) => k === key && v === value);

const MIN_MASKABLE_LENGTH = 8;
const BASE64_LINE = 76;

type SecretField = { key: string; value: string; secret?: boolean };

export function createSecretValueMasker(
  env: Record<string, string> | undefined,
  fields: readonly SecretField[] = [],
  label?: string,
): (text: string) => string {
  const explicit = new Set(fields.filter((f) => f.secret !== false && env?.[f.key] === f.value).map((f) => f.key));
  const labels = new Map<string, string>();
  for (const [key, value] of Object.entries(executionSecretEnv(env, fields))) {
    const short = value.length < MIN_MASKABLE_LENGTH;
    const name = label ?? key;
    if (!value || (short && !explicit.has(key))) continue;
    labels.set(value, name);
    if (short) continue;
    labels.set(encodeURIComponent(value), name);
    labels.set(Buffer.from(value, "utf8").toString("base64url"), name);
    for (const text of [value, `${value}\n`]) {
      const encoded = Buffer.from(text, "utf8").toString("base64").replace(/=+$/, "");
      labels.set(encoded, name);
      const lines = Array.from({ length: Math.ceil(encoded.length / BASE64_LINE) }, (_, i) => i * BASE64_LINE);
      labels.set(lines.map((start) => encoded.slice(start, start + BASE64_LINE)).join("\n"), name);
    }
  }
  return replaceSecrets(labels);
}

function replaceSecrets(labels: Map<string, string>): (text: string) => string {
  if (!labels.size) return (text) => text;
  const needles = [...labels.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(needles.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return (text) => text.replace(pattern, (needle) => `<redacted:${labels.get(needle)}>`);
}

export class MaskedExecutionError extends Error {
  readonly code: unknown;

  constructor(original: unknown, mask: (text: string) => string, message: string) {
    super(message);
    this.name = original instanceof Error ? original.name : "Error";
    this.code = (original as { code?: unknown } | null)?.code;
    if (original instanceof Error && original.stack) this.stack = mask(original.stack);
  }
}

export function createExactSecretValueMasker(values: Iterable<string>): (text: string) => string {
  return replaceSecrets(new Map([...values].filter(Boolean).map((value) => [value, "credential"])));
}

export function executionSecretEnv(
  env: Record<string, string> | undefined,
  fields: readonly SecretField[] = [],
): Record<string, string> {
  const secrets = Object.fromEntries(Object.entries(env ?? {}).filter(([key, value]) => !nonSecret(key, value)));
  const injected = fields.filter((field) => env?.[field.key] === field.value);
  for (const field of injected) if (field.secret === false) delete secrets[field.key];
  for (const field of injected) if (field.secret !== false) secrets[field.key] = field.value;
  return secrets;
}
