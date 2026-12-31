const SENSITIVE_KEY_SUFFIXES = [
  "token",
  "apikey",
  "secret",
  "accesskey",
  "privatekey",
  "credential",
  "credentials",
  "password",
  "passphrase",
  "authorization",
  "cookie",
];

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, "");
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function redactStructuredDiagnosticsValue(value: unknown, sensitive = false): unknown {
  if (sensitive) return "[redacted]";
  if (Array.isArray(value)) return value.map((item) => redactStructuredDiagnosticsValue(item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactStructuredDiagnosticsValue(item, isSensitiveKey(key))]),
  );
}

function redactStructuredDiagnostics(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return value;
    return JSON.stringify(redactStructuredDiagnosticsValue(parsed));
  } catch {
    return value;
  }
}

export const GITHUB_TOKEN_PREFIXES = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"];
export const GITLAB_TOKEN_PREFIXES = [
  "glpat-",
  "gloas-",
  "gldt-",
  "glrt-",
  "glrtr-",
  "glcbt-",
  "gljsrt-",
  "glptt-",
  "glft-",
  "glimt-",
  "glagent-",
  "glwt-",
  "glsoat-",
  "glffct-",
  "glhcat-",
];
const TOKEN_LITERAL = new RegExp(
  `\\b(?:${[...GITHUB_TOKEN_PREFIXES, ...GITLAB_TOKEN_PREFIXES, "xox[a-z]-", "sk-", "AKIA"].join("|")})[\\w.-]{8,}`,
  "g",
);

export function maskSecretLiterals(value: string): string {
  return redactStructuredDiagnostics(value)
    .replace(
      /(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|credential|credentials|password|passphrase|secret|token|authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)\[[\s\S]*?(?:\]|$)/gi,
      "$1[redacted]",
    )
    .replace(
      /(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|credential|credentials|password|passphrase|secret|token|authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)\{[\s\S]*$/gi,
      "$1{redacted}",
    )
    .replace(
      /(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|credential|credentials|password|passphrase|secret|token|authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)(["'])(?:(?:\\[\s\S])|(?!\2)[\s\S])*(?:\2|$)/gi,
      "$1$2[redacted]$2",
    )
    .replace(
      /(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|credential|credentials|password|passphrase|secret|token|authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?!(?:["'$]|\[))[^,\r\n}\]]+/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:Basic|Digest)\s+(?!\$)\S+/gi, "[redacted]")
    .replace(/\bBearer\s+(?!\$)\S+/gi, "Bearer [redacted]")
    .replace(TOKEN_LITERAL, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]");
}

export function redactSecrets(value: string): string {
  return maskSecretLiterals(value).replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g, "[redacted]");
}
