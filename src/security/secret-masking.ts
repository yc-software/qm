import { REVIEW_GATE_ENV } from "../sandbox/review-gate.ts";
import { errMessage } from "../util/errors.ts";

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
const BASE64_ALPHABET = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_=");

type SecretField = { key: string; value: string; secret?: boolean };

export function createSecretValueMasker(
  env: Record<string, string> | undefined,
  fields: readonly SecretField[] = [],
  label?: string,
): (text: string) => string {
  const explicit = new Set(fields.filter((f) => f.secret !== false && env?.[f.key] === f.value).map((f) => f.key));
  const labels = new Map<string, string>();
  const encoded = new Map<string, string>();
  for (const [key, value] of Object.entries(executionSecretEnv(env, fields))) {
    const short = value.length < MIN_MASKABLE_LENGTH;
    const name = label ?? key;
    if (!value || (short && !explicit.has(key))) continue;
    labels.set(value, name);
    if (short) continue;
    labels.set(encodeURIComponent(value), name);
    for (const part of value.split("'")) if (part.length >= MIN_MASKABLE_LENGTH) labels.set(part, name);
    for (const needle of base64Needles(value)) encoded.set(needle, name);
  }
  return replaceSecrets(labels, encoded);
}

function base64Needles(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [0, 1, 2].flatMap((offset) => {
    const base64 = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const stable = base64.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    return [stable, stable.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

function* matchStarts(text: string, needle: string) {
  const first = text.indexOf(needle);
  if (first < 0) return;
  yield first;
  if (first + needle.length === text.length) return;
  const prefix = new Uint32Array(needle.length);
  function advance(matched: number, char: string) {
    while (matched && needle[matched] !== char) matched = prefix[matched - 1]!;
    return matched + Number(needle[matched] === char);
  }
  for (let i = 1; i < needle.length; i++) prefix[i] = advance(prefix[i - 1]!, needle[i]!);
  let matched = needle.length;
  for (let i = first + needle.length; i < text.length; i++) {
    matched = advance(matched, text[i]!);
    if (matched === needle.length) yield i - matched + 1;
  }
}

function collectMatches(
  original: string,
  needles: Map<string, string>,
  record: (start: number, end: number, replacement: string) => void,
  encoded: boolean,
) {
  const positions: number[] = [];
  let text = original;
  if (encoded && (original.includes("\n") || original.includes("\r"))) {
    for (let i = 0; i < original.length; i++) if (original[i] !== "\n" && original[i] !== "\r") positions.push(i);
    text = positions.map((i) => original[i]).join("");
  }
  for (const [needle, name] of needles) {
    const replacement = `<redacted:${name}>`;
    let previousEnd = 0;
    for (const at of matchStarts(text, needle)) {
      const last = at + needle.length - 1;
      let start = positions[at] ?? at;
      let end = (positions[last] ?? last) + 1;
      if (end <= previousEnd) continue;
      if (encoded) {
        while (start > previousEnd && BASE64_ALPHABET.has(original[start - 1]!)) start--;
        while (end < original.length && BASE64_ALPHABET.has(original[end]!)) end++;
      }
      record(start, end, replacement);
      previousEnd = end;
    }
  }
}

function replaceSecrets(labels: Map<string, string>, encoded?: Map<string, string>): (text: string) => string {
  if (!labels.size) return (text) => text;
  return (text) => {
    let ends: Uint32Array | undefined;
    const replacements: string[] = [];
    function record(start: number, end: number, replacement: string) {
      ends ??= new Uint32Array(text.length);
      if (end <= ends[start]!) return;
      ends[start] = end;
      replacements[start] = replacement;
    }
    collectMatches(text, labels, record, false);
    if (encoded?.size) collectMatches(text, encoded, record, true);
    if (!ends) return text;
    let out = "";
    let cursor = 0;
    for (let start = 0; start < text.length; start++) {
      const end = ends[start]!;
      if (end <= cursor) continue;
      if (start >= cursor) out += text.slice(cursor, start) + replacements[start]!;
      cursor = end;
    }
    return out + text.slice(cursor);
  };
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

export function maskExecutionError(error: unknown, mask: (text: string) => string): unknown {
  const message = errMessage(error);
  const masked = mask(message);
  return masked === message ? error : new MaskedExecutionError(error, mask, masked);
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
