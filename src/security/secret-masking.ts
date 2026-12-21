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
const BASE64_RUN = /(?:(?:[\w+/-]{76}|[\w+/-]{64})\r?\n)+[\w+/-]*=*|[\w+/-]{11,}=*/g;

type SecretField = { key: string; value: string; secret?: boolean };

export function createSecretValueMasker(
  env: Record<string, string> | undefined,
  fields: readonly SecretField[] = [],
  label?: string,
): (text: string) => string {
  const explicit = new Set(fields.filter((f) => f.secret !== false && env?.[f.key] === f.value).map((f) => f.key));
  const labels = new Map<string, string>();
  const decodable: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(executionSecretEnv(env, fields))) {
    const short = value.length < MIN_MASKABLE_LENGTH;
    const name = label ?? key;
    if (!value || (short && !explicit.has(key))) continue;
    labels.set(value, name);
    if (short) continue;
    decodable.push([value, name]);
    labels.set(encodeURIComponent(value), name);
    labels.set(Buffer.from(value, "utf8").toString("base64").replace(/=+$/, ""), name);
    labels.set(Buffer.from(value, "utf8").toString("base64url"), name);
  }
  const replace = replaceSecrets(labels);
  if (!decodable.length) return replace;
  const decoded = (run: string) => {
    const text = Buffer.from(run, "base64").toString("utf8");
    const hit = decodable.find(([value]) => text.includes(value));
    return hit ? `<redacted:${hit[1]}>` : run;
  };
  return (text) => replace(text.replace(BASE64_RUN, decoded));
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
