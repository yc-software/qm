import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { orgId as configOrgId } from "../../config.ts";
import {
  botWorkInPersonsName,
  mintCapabilityToken,
  scopeAuthorizationClaims,
  verifyCapabilityToken,
  MEMORY_BRAIN_DROP_AUD,
  SECRET_DROP_AUD,
  type CapabilityClaims,
} from "../../auth/capability-token.ts";
import { webhookMark } from "../../core/turn-origin.ts";
import { envCredentialId, isPersonalCredentialEnvKey, type GrantMode } from "../../credentials/keychain.ts";
import { SECRET_DROP_TTL_MS, type SecretDropField, type SecretDropRecord } from "../../credentials/secret-drop.ts";
import {
  brainRefusal,
  MemoryRegistryError,
  readRegistry,
  REGISTRY_ERRORS,
  setBrainSecret,
  type MemoryRegistry,
} from "../../memory/registry.ts";
import { isSharedScope, parseScopeId } from "../../types.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import { escapeHtml } from "../../../plugins/chassis/src/html-escape.ts";
import { sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import {
  adminStanding,
  audit,
  BOT_WORK_PERSON_CREDENTIAL,
  orgScope,
  personalCapability,
  resolveCapabilityDestination,
  verifiedConversationSpeaker,
} from "./shared.ts";
import { reportFailureAs, swallow } from "../../util/errors.ts";

const KEYCHAIN_HELP =
  "What you enter goes straight to the keychain over TLS and is encrypted at rest. It is never shown in chat. This link works once.";
const BRAIN_HELP =
  "What you enter goes straight to QM's memory registry over TLS and is encrypted at rest. Only QM's core uses it, to call this brain; it never reaches chat, the keychain or the agent's computer. This link works once.";

function dropGone(reason: "not_found" | "expired"): string {
  return reason === "expired"
    ? "this drop link has expired — ask the agent for a fresh one"
    : "this drop link is invalid or was already used — ask the agent for a fresh one";
}

interface BrainDestination {
  label: string;
  endpoint: string;
  changed: string;
  scopes: string[];
}

const brainLabel = (label: string): string =>
  label
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{Cc}\p{Z}\s\u2800\u3164\uFFA0\u115F\u1160]+/gu, " ")
    .trim();

function dropPage(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
  :root{color-scheme:light dark;--bg:#fff;--surface:#fff;--text:#0a0a0a;--muted:#737373;--border:#e5e5e5;--secondary:#f5f5f5;--input:#e5e5e5;--cta:oklch(0.27 0.062 250);--cta-hover:oklch(0.33 0.07 250);--cta-foreground:oklch(0.99 0 0)}
  @media(prefers-color-scheme:dark){:root{--bg:oklch(0.165 0.022 250);--surface:oklch(0.205 0.024 250);--text:oklch(0.975 0.005 250);--muted:oklch(0.72 0.021 250);--border:oklch(0.275 0.024 250);--secondary:oklch(0.245 0.024 250);--input:oklch(0.325 0.026 250);--cta:oklch(0.42 0.085 250);--cta-hover:oklch(0.48 0.09 250)}}
  *{box-sizing:border-box}
  html,body{min-height:100%}
  body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
  main{min-height:100svh;padding:32px 20px;display:grid;place-items:center}
  .card{width:100%;max-width:460px;min-width:0;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:32px;text-align:left;overflow-wrap:anywhere}
  .icon{width:40px;height:40px;margin:0 0 20px;border-radius:10px;background:var(--secondary);display:grid;place-items:center}
  .icon svg{width:22px;height:22px;stroke:var(--text);fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
  h1{font-size:20px;font-weight:600;letter-spacing:-.02em;line-height:1.35;margin:0 0 8px}
  h1 code,.request code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.85em;font-weight:500;letter-spacing:0;background:color-mix(in srgb,var(--cta) 18%,var(--surface));border:1px solid color-mix(in srgb,var(--cta) 35%,var(--border));border-radius:6px;padding:2px 6px;box-decoration-break:clone;-webkit-box-decoration-break:clone}
  p{color:var(--muted);margin:0}
  .request{margin:22px 0;text-align:left;background:var(--secondary);border:1px solid var(--border);border-radius:10px;padding:12px 14px}
  .request strong{display:block;color:var(--text);font-weight:500;margin-top:4px}
  .requested{display:block;color:var(--muted);font-size:12px;margin-top:8px}
  form{display:grid;gap:16px;text-align:left}
  .field{display:grid;gap:6px;min-width:0}
  label{font-size:12.5px;font-weight:600;color:var(--muted)}
  input{width:100%;min-width:0;min-height:44px;padding:0 14px;font:inherit;font-size:16px;color:var(--text);background:var(--bg);border:1px solid var(--input);border-radius:8px}
  input:focus-visible,button:focus-visible{outline:2px solid var(--muted);outline-offset:2px}
  button{min-height:44px;padding:10px 18px;width:100%;font:inherit;font-size:13px;font-weight:500;border-radius:8px;cursor:pointer;background:var(--cta);color:var(--cta-foreground);border:1px solid var(--cta)}
  button:hover{background:var(--cta-hover);border-color:var(--cta-hover)}
  button:disabled{opacity:.5;cursor:wait}
  #done:not(:empty){margin-top:20px;padding:12px 14px;border:1px solid var(--border);border-radius:10px;background:var(--secondary);color:var(--text)}
  .help{font-size:12.5px;margin-top:22px;padding-top:20px;border-top:1px solid var(--border)}
  @media(max-width:380px){.card{padding:28px 20px}}
</style>
</head>
<body><main><section class="card" aria-labelledby="title">
<div class="icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg></div>
${content}
</section></main></body>
</html>`;
}

const DROP_FORM_SCRIPT = `const f=document.getElementById('f');f.onsubmit=async(e)=>{e.preventDefault();const inputs=[...f.querySelectorAll('input')];const go=document.getElementById('go');go.disabled=true;const keyed=inputs.filter((el)=>el.dataset.key);const body=keyed.length?{values:Object.fromEntries(keyed.map((el)=>[el.dataset.key,el.value]))}:{secret:inputs[0].value};const r=await fetch('/drop/'+encodeURIComponent(f.dataset.drop)+location.search,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});inputs.forEach(el=>el.value='');if(r.ok){f.remove();document.getElementById('done').textContent='Received — you can close this tab and return to the conversation.';}else{const m=(await r.json().catch(()=>null))?.message;document.getElementById('done').textContent=m?'Could not save: '+m:'Could not save (the link may have expired, been used, or was missing a field).';go.disabled=false;}};`;
const DROP_PAGE_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${createHash("sha256").update(DROP_FORM_SCRIPT).digest("base64")}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`;

function sendDropPage(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": DROP_PAGE_CSP,
    "cross-origin-opener-policy": "same-origin",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

const MAX_DROP_FIELDS = 8;

function parseDropFields(raw: unknown): SecretDropField[] | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_DROP_FIELDS) return "invalid";
  const out: SecretDropField[] = [];
  const seen = new Set<string>();
  for (const f of raw) {
    const key = (f as { key?: unknown })?.key;
    if (typeof key !== "string" || !isPersonalCredentialEnvKey(key) || seen.has(key)) return "invalid";
    seen.add(key);
    const labelRaw = (f as { label?: unknown })?.label;
    const label = typeof labelRaw === "string" && labelRaw.trim() ? labelRaw.trim().slice(0, 80) : undefined;
    const secret = (f as { secret?: unknown })?.secret === false ? false : true;
    out.push({ key, ...(label ? { label } : {}), secret });
  }
  return out;
}

function formFields(fields?: SecretDropField[]): Array<{ key: string | null; label: string; secret: boolean }> {
  if (fields?.length) return fields.map((f) => ({ key: f.key, label: f.label ?? f.key, secret: f.secret !== false }));
  return [{ key: null, label: "Paste the secret here", secret: true }];
}

function dropNotYoursHtml(): string {
  return dropPage(
    "Not your link",
    `<h1 id="title">This link is for someone else</h1><p>This credential request was created for a different teammate. If it was meant for you, sign in as yourself and open it again.</p>`,
  );
}

function brainRefusedHtml(): string {
  return dropPage(
    "Memory brain access removed",
    `<h1 id="title">You can no longer set this brain's secret</h1><p>Your access to this brain changed after the link was made. It works again if an org admin restores your access.</p>`,
  );
}

const lostBrainAccess = (refusal: string) => `you can no longer set this brain's secret: ${refusal}`;

function brainChangedHtml(): string {
  return dropPage(
    "Memory brain changed",
    `<h1 id="title">This memory brain changed after the link was made</h1><p>The brain this link was made for was removed or moved to another address, so the link can't set its secret. It works again if the brain moves back. Otherwise, ask the agent for a fresh link.</p>`,
  );
}

function auditBrainRefusal(ctx: Pick<ApiCtx, "deps" | "tenant">, drop: SecretDropRecord, message: string): void {
  audit(ctx, {
    principalId: drop.ownerId,
    action: "memory-registry.brain.secret.refused",
    resource: `${drop.memoryBrain!.id}: ${message}`,
    scopeLabel: orgScope(ctx.deps),
  });
}

function dropScopeAuthorized(ctx: ApiCtx, rec: SecretDropRecord, claims?: CapabilityClaims): Promise<boolean> {
  const audienceScopeId = rec.audienceScopeId;
  if (!audienceScopeId || !isSharedScope(audienceScopeId)) return Promise.resolve(true);
  return ctx.app
    .authorizesCapabilityScope(
      scopeAuthorizationClaims({
        ...claims,
        actorId: rec.ownerId,
        scopeId: audienceScopeId,
        scopeVersion: rec.scopeVersion,
      }),
    )
    .catch(reportFailureAs("secret drop: conversation membership check", false));
}

async function dropLinkClaims(
  ctx: ApiCtx,
  dropId: string,
  rec: SecretDropRecord,
): Promise<CapabilityClaims | true | null> {
  if (!rec.requiresToken) return true;
  const capSecret = ctx.capabilityKeys;
  const token = ctx.url.searchParams.get("t");
  if (!capSecret || !token) return null;
  const claims = await verifyCapabilityToken(token, capSecret);
  if (
    !claims ||
    claims.tenant !== ctx.tenant?.id ||
    claims.aud !== (rec.memoryBrain ? MEMORY_BRAIN_DROP_AUD : SECRET_DROP_AUD) ||
    claims.drop !== dropId ||
    !samePerson(claims.actorId, rec.ownerId) ||
    (rec.audienceScopeId && claims.scopeId !== rec.audienceScopeId)
  )
    return null;
  return claims;
}

interface DropDisclosure {
  requester?: string;
  conversation?: string;
  host?: string;
  grantMode?: GrantMode;
  replaces?: number;
}

function dropDisclosureHtml(service: string, d: DropDisclosure): string {
  const where = d.conversation ? escapeHtml(d.conversation) : "this conversation";
  const lines = [
    d.host ? `It is only sent to <code>${escapeHtml(d.host)}</code>.` : "",
    d.grantMode === "standing" ? `Everyone in ${where} can use it until you revoke it.` : "",
    d.grantMode === "once" ? `${where} can use it once.` : "",
    d.replaces
      ? `It replaces your <code>${escapeHtml(service)}</code> credential saved ${escapeHtml(utcStamp(d.replaces))}.`
      : "",
  ].filter(Boolean);
  return lines.length
    ? `<div class="request"><p>Where it goes:</p>${lines.map((l) => `<strong>${l}</strong>`).join("")}</div>`
    : "";
}

const utcStamp = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ") + " UTC";

function dropFormHtml(
  dropId: string,
  rec: { service: string; purpose: string; fields?: SecretDropField[]; createdAt?: number } | null,
  brain?: BrainDestination,
  disclosure: DropDisclosure = {},
): string {
  if (!rec) {
    return dropPage(
      "Secret drop",
      `<h1 id="title">This link has expired</h1><p>Secret-drop links are single-use. Ask the agent for a fresh one.</p>`,
    );
  }
  const service_ = escapeHtml(rec.service);
  const purpose_ = escapeHtml(rec.purpose);
  const requested_ = escapeHtml(
    [
      "Requested",
      disclosure.requester ? `by ${disclosure.requester}` : "",
      disclosure.conversation ? `in ${disclosure.conversation}` : "",
      rec.createdAt ? utcStamp(rec.createdAt) : "",
    ]
      .filter(Boolean)
      .join(" "),
  );
  const fields = formFields(rec.fields);
  const multi = fields.length > 1 || fields[0]!.key !== null;
  const inputs = fields
    .map(
      (f, i) =>
        `<div class="field"><label for="field-${i}">${escapeHtml(f.key === null ? "Credential" : f.label)}</label><input id="field-${i}"${f.key === null ? "" : ` data-key="${escapeHtml(f.key)}"`} type=${f.secret ? "password" : "text"} required autocomplete=off autocapitalize=off spellcheck=false placeholder="${escapeHtml(f.label)}"></div>`,
    )
    .join("\n");
  return dropPage(
    "Provide a credential",
    `<h1 id="title">Provide your <code>${service_}</code> ${multi ? "login" : "credential"}</h1>
<div class="request"><p>The agent asked for this so it can:</p><strong>${purpose_}</strong><span class="requested">${requested_}</span></div>
${dropDisclosureHtml(rec.service, disclosure)}
${
  brain
    ? `<div class="request"><p>Where conversation text goes:</p><strong><code>${escapeHtml(brain.endpoint)}</code></strong><span class="requested">Named “<bdi>${escapeHtml(brain.label)}</bdi>”. ${escapeHtml(brain.changed)}</span><span class="requested">QM sends recall queries to this brain and saves facts only where capture is enabled. Bound scopes: ${escapeHtml(brain.scopes.length ? brain.scopes.join(", ") : "none yet")}.</span></div>`
    : ""
}
<form id=f data-drop="${escapeHtml(dropId)}">
${inputs}
<button id=go type="submit">Submit securely</button>
</form>
<p id=done role="status" aria-live="polite"></p>
<p class="help">${brain ? BRAIN_HELP : KEYCHAIN_HELP}</p>
<script>${DROP_FORM_SCRIPT}</script>
`,
  );
}

async function brainTarget(
  ctx: ApiCtx,
  b: Record<string, unknown>,
  actorId: string,
): Promise<SecretDropRecord["memoryBrain"] | null> {
  const { res, deps } = ctx;
  const extra = Object.keys(b).filter((key) => key !== "memoryBrain" && key !== "purpose");
  if (extra.length) {
    sendJson(res, 400, {
      error: "bad_request",
      message: `a memoryBrain drop takes only purpose, not ${extra.join(", ")}`,
    });
    return null;
  }
  const record = readRegistry((await deps.memoryRegistry.current()).record);
  const actor = canonicalPerson(actorId);
  const brain = record.brains.find(({ id }) => id === b.memoryBrain);
  const refusal = brainRefusal(
    record,
    brain ?? { id: String(b.memoryBrain) },
    actor,
    await adminStanding(deps, tenantOf(ctx), actor),
  );
  if (refusal) {
    sendJson(res, 403, { error: "forbidden", message: refusal });
    return null;
  }
  if (!brain) {
    sendJson(res, 404, { error: "not_found", message: `no memory brain ${String(b.memoryBrain)}` });
    return null;
  }
  return { id: brain.id, url: brain.url };
}

async function brainDestination(
  ctx: ApiCtx,
  rec: SecretDropRecord,
): Promise<BrainDestination | { status: 403 | 409; refused: string } | undefined> {
  const target = rec.memoryBrain;
  if (!target) return undefined;
  const record = readRegistry((await ctx.deps.memoryRegistry.current()).record);
  const brain = record.brains.find(({ id }) => id === target.id);
  if (!brain) return { status: 409, refused: `brain ${target.id} was removed after this link was made` };
  const owner = canonicalPerson(rec.ownerId);
  const refusal = brainRefusal(record, brain, owner, await adminStanding(ctx.deps, tenantOf(ctx), owner));
  if (refusal) return { status: 403, refused: lostBrainAccess(refusal) };
  if (brain.url !== target.url) return { status: 409, refused: `brain ${target.id} changed after this link was made` };
  const url = new URL(target.url);
  return {
    label: brainLabel(brain.label),
    endpoint: `${url.origin}${url.pathname}`,
    changed: `Last changed by ${brain.updatedBy}${brain.updatedByAgent ? " through the agent" : ""}, ${utcStamp(brain.updatedAt)}.`,
    scopes: record.bindings
      .filter((binding) => binding.brain === target.id)
      .map(({ scope }) => {
        if (scope === "personal") return "every member's personal memory";
        const { kind, ref } = parseScopeId(scope);
        if (kind !== "personal") return scope;
        return ref === owner ? "your personal memory" : `${ref}'s personal memory`;
      }),
  };
}

async function saveBrainSecret(
  ctx: ApiCtx,
  drop: SecretDropRecord,
  secret: string,
  take: () => Promise<SecretDropRecord | undefined>,
): Promise<void> {
  const { res, deps } = ctx;
  const registry = deps.memoryRegistry;
  if (!registry) return sendJson(res, 404, { error: "not_found" });
  const target = drop.memoryBrain!;
  const refuse = (status: number, error: string, message: string) => {
    auditBrainRefusal(ctx, drop, message);
    return sendJson(res, status, { error, message });
  };
  const owner = canonicalPerson(drop.ownerId);
  const standing = await adminStanding(deps, tenantOf(ctx), owner);
  const save = (record: MemoryRegistry, clientSecretRef?: string) => {
    const brain = record.brains.find(({ id }) => id === target.id);
    const refusal = brain && brainRefusal(record, brain, owner, standing);
    if (refusal) throw new MemoryRegistryError(403, lostBrainAccess(refusal));
    return setBrainSecret(record, target, secret, {
      ...registry,
      actor: drop.ownerId,
      now: Date.now(),
      ...(clientSecretRef ? { clientSecretRef } : {}),
    });
  };
  try {
    await registry.update(save, { brainId: target.id, value: secret });
    if (!(await take())) return;
  } catch (error) {
    if (!(error instanceof MemoryRegistryError)) throw error;
    return refuse(error.status, REGISTRY_ERRORS[error.status], error.message);
  }
  audit(ctx, {
    principalId: drop.ownerId,
    action: "memory-registry.brain.secret",
    resource: target.id,
    scopeLabel: orgScope(deps),
  });
  return sendJson(res, 200, { ok: true, brain: target.id });
}

async function mintDrop(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const capability = personalCapability(ctx);
  if (!deps.keychain) return sendJson(res, 404, { error: "not_found" });
  if (!capability)
    return sendJson(res, 401, {
      error: "unauthorized",
      message: "secret-drop mint requires an agent capability token",
    });
  const capSecret = ctx.capabilityKeys?.[0];
  if (!capSecret)
    return sendJson(res, 500, { error: "misconfigured", message: "no capability secret to bind the drop link with" });
  if (await botWorkInPersonsName(ctx.deps.admin.users, capability))
    return sendJson(res, 403, { error: "forbidden", message: BOT_WORK_PERSON_CREDENTIAL });
  const b = body as {
    service?: unknown;
    envKey?: unknown;
    host?: unknown;
    purpose?: unknown;
    grantMode?: unknown;
    fields?: unknown;
    onBehalfOf?: unknown;
    memoryBrain?: unknown;
  };
  const brain = b.memoryBrain === undefined ? undefined : await brainTarget(ctx, b, capability.actorId);
  if (brain === null) return;
  const service = brain ? `memory brain ${brain.id}` : b.service;
  if (typeof service !== "string" || !service.trim() || typeof b.purpose !== "string" || !b.purpose.trim()) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "expected { service, purpose, envKey?, host?, grantMode?, fields? } or { memoryBrain, purpose }",
    });
  }
  if (b.grantMode !== undefined && b.grantMode !== "once" && b.grantMode !== "standing") {
    return sendJson(res, 400, { error: "bad_request", message: 'grantMode must be "once" or "standing"' });
  }
  const fields = parseDropFields(b.fields);
  if (fields === "invalid") {
    return sendJson(res, 400, {
      error: "bad_request",
      message: `fields must be 1–${MAX_DROP_FIELDS} items of { key: ENV_VAR_NAME outside AGENT_*, label?, secret? } with unique keys`,
    });
  }
  const envKey = typeof b.envKey === "string" ? b.envKey.trim() : "";
  if (envKey && !isPersonalCredentialEnvKey(envKey)) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: `envKey ${envKey} must be a valid environment-variable name outside AGENT_*`,
    });
  }
  let ownerId = capability.actorId;
  if (typeof b.onBehalfOf === "string" && b.onBehalfOf.trim() && !samePerson(b.onBehalfOf, capability.actorId)) {
    const speaker = await verifiedConversationSpeaker(ctx, b.onBehalfOf.trim());
    if ("error" in speaker) return sendJson(res, 403, { error: "forbidden", message: speaker.error });
    ownerId = speaker.principalId;
  }
  const scope = parseScopeId(capability.scopeId);
  const wantsGrant = scope.kind === "channel" || scope.kind === "group";
  const dest = resolveCapabilityDestination(capability, undefined);
  const { dropId } = await deps.secretDrops.mint({
    ownerId,
    orgId: configOrgId(),
    service: service.trim(),
    ...(envKey ? { envKey } : {}),
    ...(typeof b.host === "string" && b.host.trim() ? { host: b.host.trim() } : {}),
    ...(fields ? { fields } : {}),
    purpose: b.purpose.trim(),
    requestedBy: capability.actorId,
    audienceScopeId: capability.scopeId,
    ...(brain
      ? { memoryBrain: brain }
      : {
          ...(wantsGrant ? { grantMode: (b.grantMode as GrantMode | undefined) ?? "standing" } : {}),
          ...(wantsGrant && capability.scopeVersion ? { scopeVersion: capability.scopeVersion } : {}),
          ...(dest.ok && dest.destination ? { destination: dest.destination } : {}),
          ...(capability.threadRef ? { threadRef: capability.threadRef } : {}),
          ...webhookMark(capability),
          ...(capability.runId ? { continuesRunId: capability.runId } : {}),
        }),
    requiresToken: true,
  });
  audit(ctx, {
    principalId: capability.actorId,
    action: "keychain.drop.mint",
    resource: `${service.trim()}:${dropId}${samePerson(ownerId, capability.actorId) ? "" : ` (onBehalfOf ${ownerId})`}`,
    scopeLabel: capability.scopeId,
  });
  const linkToken = await mintCapabilityToken(
    {
      actorId: ownerId,
      scopeId: capability.scopeId,
      ...(capability.botActor ? { botActor: true } : {}),
      ...(capability.internalAudience ? { internalAudience: true } : {}),
      ...(capability.personAuthority ? { personAuthority: true } : {}),
      ...(capability.members ? { members: capability.members } : {}),
      aud: brain ? MEMORY_BRAIN_DROP_AUD : SECRET_DROP_AUD,
      drop: dropId,
      exp: Date.now() + SECRET_DROP_TTL_MS,
    },
    capSecret,
    deps.capabilityTokenCompression,
  );
  const formPath = `/drop/${dropId}/form?t=${encodeURIComponent(linkToken)}`;
  const base = (deps.portalUrl ?? deps.publicUrl)?.replace(/\/$/, "");
  return sendJson(res, 200, { dropId, formPath, url: base ? `${base}${formPath}` : formPath });
}

async function dropDisclosure(ctx: ApiCtx, rec: SecretDropRecord): Promise<DropDisclosure> {
  const { app, deps } = ctx;
  const shared = isSharedScope(rec.audienceScopeId);
  const [requester, context, existing] = await Promise.all([
    samePerson(rec.requestedBy, rec.ownerId)
      ? undefined
      : app.directoryMember(rec.requestedBy).then((m) => m?.displayName || rec.requestedBy),
    shared ? app.listContexts(rec.ownerId).then((all) => all.find((c) => c.scopeId === rec.audienceScopeId)) : null,
    deps.keychain?.getCredential(
      envCredentialId(rec.ownerId, rec.service, rec.fields?.map((f) => f.key) ?? (rec.envKey ? [rec.envKey] : [])),
    ),
  ]);
  const name = context?.name;
  const conversation = name && context.kind === "channel" ? `#${name}` : name;
  return {
    ...(requester ? { requester } : {}),
    ...(conversation ? { conversation } : {}),
    ...(rec.host ? { host: rec.host } : {}),
    ...(rec.grantMode ? { grantMode: rec.grantMode } : {}),
    ...(existing ? { replaces: existing.updatedAt } : {}),
  };
}

async function dropForm(ctx: ApiCtx): Promise<void> {
  const { res, deps, params } = ctx;
  const peeked = deps.secretDrops ? await deps.secretDrops.peek(params.id!) : ({ ok: false } as const);
  if (!peeked.ok) {
    return sendDropPage(res, 404, dropFormHtml(params.id!, null));
  }
  if (!(await dropLinkClaims(ctx, params.id!, peeked.rec))) {
    return sendDropPage(res, 404, dropFormHtml(params.id!, null));
  }
  if (!samePerson(ctx.actor?.p, peeked.rec.ownerId)) {
    return sendDropPage(res, 403, dropNotYoursHtml());
  }
  const rec = {
    service: peeked.rec.service,
    purpose: peeked.rec.purpose,
    fields: peeked.rec.fields,
    createdAt: peeked.rec.createdAt,
  };
  const brain = await brainDestination(ctx, peeked.rec);
  if (brain && "refused" in brain) {
    auditBrainRefusal(ctx, peeked.rec, brain.refused);
    return sendDropPage(res, brain.status, brain.status === 403 ? brainRefusedHtml() : brainChangedHtml());
  }
  sendDropPage(res, 200, dropFormHtml(params.id!, rec, brain, brain ? {} : await dropDisclosure(ctx, peeked.rec)));
}

async function redeemDrop(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, params } = ctx;
  if (!deps.keychain) return sendJson(res, 404, { error: "not_found" });
  const { secret, values } = body as { secret?: unknown; values?: unknown };
  const peeked = await deps.secretDrops.peek(params.id!);
  if (!peeked.ok) return sendJson(res, 404, { error: "not_found", message: dropGone(peeked.reason) });
  const linkClaims = await dropLinkClaims(ctx, params.id!, peeked.rec);
  if (!linkClaims) {
    return sendJson(res, 404, {
      error: "not_found",
      message: "this drop link is invalid or was already used — ask the agent for a fresh one",
    });
  }
  if (!samePerson(ctx.actor?.p, peeked.rec.ownerId)) {
    return sendJson(res, 403, {
      error: "forbidden",
      message: "sign in as the account owner to complete this credential drop",
    });
  }
  if (peeked.rec.orgId !== undefined && peeked.rec.orgId !== configOrgId())
    return sendJson(res, 404, { error: "not_found", message: "this drop link is for a different org" });
  const attestation = linkClaims === true ? undefined : linkClaims;
  if (!peeked.rec.memoryBrain && !(await dropScopeAuthorized(ctx, peeked.rec, attestation))) {
    return sendJson(res, 409, {
      error: "scope_changed",
      message: "couldn't confirm you're still in this conversation — try again, or ask the agent for a fresh link",
    });
  }
  const dropFieldDefs = peeked.rec.fields;
  let saveFields: Array<{ envKey: string; value: string; secret: boolean }> | undefined;
  if (dropFieldDefs?.length) {
    const vmap = (typeof values === "object" && values ? values : {}) as Record<string, unknown>;
    saveFields = [];
    for (const f of dropFieldDefs) {
      const v = vmap[f.key];
      if (typeof v !== "string" || !v.trim())
        return sendJson(res, 400, { error: "bad_request", message: `missing value for ${f.key}` });
      saveFields.push({ envKey: f.key, value: v.trim(), secret: f.secret !== false });
    }
  } else if (typeof secret !== "string" || !secret.trim()) {
    return sendJson(res, 400, { error: "bad_request", message: "expected { secret }" });
  }
  const drops = deps.secretDrops;
  const take = async (): Promise<SecretDropRecord | undefined> => {
    const redeemed = await drops.redeem(params.id!);
    if (!redeemed.ok) return void sendJson(res, 404, { error: "not_found", message: dropGone(redeemed.reason) });
    return redeemed.rec;
  };
  if (peeked.rec.memoryBrain) return saveBrainSecret(ctx, peeked.rec, secret as string, take);
  const keychain = deps.keychain;
  const meta = await keychain.save({
    ownerId: peeked.rec.ownerId,
    service: peeked.rec.service,
    ...(saveFields ? { fields: saveFields } : { secret: secret as string }),
    ...(!saveFields && peeked.rec.envKey ? { envKey: peeked.rec.envKey } : {}),
    ...(peeked.rec.host ? { host: peeked.rec.host } : {}),
    origin: "secret-drop",
  });
  const drop = await take();
  if (!drop) return;
  const mayShare = await dropScopeAuthorized(ctx, drop, attestation);
  let grantId: string | undefined;
  if (mayShare && drop.grantMode && drop.audienceScopeId) {
    const grant = await keychain.createGrant({
      credentialId: meta.id,
      ownerId: drop.ownerId,
      audienceScopeId: drop.audienceScopeId,
      mode: drop.grantMode,
      purpose: drop.purpose,
      ...(attestation?.botActor ? { botActor: true } : {}),
    });
    grantId = grant.id;
  }
  audit(ctx, {
    principalId: drop.ownerId,
    action: "keychain.drop.redeem",
    resource: `${meta.service}:${meta.id}`,
    scopeLabel: drop.audienceScopeId ?? drop.ownerId,
  });
  if (mayShare && drop.audienceScopeId) {
    void (async () => {
      const pending = (
        await deps.secretDrops.siblings(drop).catch(reportFailureAs("secret-drop: pending siblings", []))
      ).map((s) => s.service);
      await deps.fireDropResolution?.({
        id: params.id!,
        ownerId: drop.ownerId,
        service: meta.service,
        purpose: drop.purpose,
        audienceScopeId: drop.audienceScopeId!,
        ...(drop.destination ? { destination: drop.destination } : {}),
        ...(drop.threadRef ? { threadRef: drop.threadRef } : {}),
        ...(drop.continuesRunId ? { continuesRunId: drop.continuesRunId } : {}),
        ...(grantId ? { grantId } : {}),
        ...(meta.credentialHandle ? { credentialHandle: meta.credentialHandle } : {}),
        granted: !!grantId,
        ...(pending.length ? { pendingSiblings: pending } : {}),
        ...(attestation?.botActor ? { botActor: true } : {}),
        ...(drop.webhookOrigin ? { webhookOrigin: true } : {}),
      });
    })().catch((e) => swallow("secret-drop: resolution fire failed", e));
  }
  return sendJson(res, 200, { ok: true, credential: meta });
}

export const secretDropRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: "/v1/keychain/drops", browser: true, actor: "person", auth: "either", handle: mintDrop },
  { method: "GET", path: "/v1/keychain/drops/:id/form", actor: "person", auth: "source", handle: dropForm },
  { method: "POST", path: "/v1/keychain/drops/:id", actor: "person", auth: "source", handle: redeemDrop },
];
