import { createHash, randomUUID } from "node:crypto";
import { escapeHtml } from "../../../plugins/chassis/src/http.ts";
import { mintSignedPayload, verifySignedPayload } from "../../auth/signed-token.ts";
import { validEmail } from "../../identity/external-members.ts";
import { resolveBranding } from "../../resolution/branding.ts";
import { inTenant } from "../../tenants/claim.ts";
import { isTenantId } from "../../tenants/context.ts";
import { reportFailure } from "../../util/errors.ts";
import { trimTrailingSlashes } from "../../util/text.ts";
import { sendJson } from "../http.ts";
import { admission } from "./auth-broker.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { audit, isObj, orgScope } from "./shared.ts";

const LINK_TTL_MS = 15 * 60 * 1000;
const challenge = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

type Workspace = { tenant: string; name: string };

async function workspacesFor(ctx: ApiCtx, email: string): Promise<Workspace[]> {
  const { deps } = ctx;
  const tenants = deps.directory.tenantsForEmail;
  if (ctx.tenant || !tenants) {
    const admitted = await admission(ctx, email);
    if (!admitted.allowed || admitted.appOnly) return [];
    const branding = await resolveBranding(deps.config, orgScope(deps), deps.brandingDefault);
    return [{ tenant: tenantOf(ctx).id, name: typeof branding.selfLabel === "string" ? branding.selfLabel : "QM" }];
  }
  const found: Workspace[] = [];
  for (const { id, brandName, handle } of await tenants(email)) {
    const admitted = await inTenant(id, (tenant) => admission({ ...ctx, tenant }, email, true));
    if (admitted.allowed && !admitted.appOnly) found.push({ tenant: id, name: brandName ?? handle ?? "QM" });
  }
  return found;
}

function renderDesktopSignInEmail(links: ReadonlyArray<{ name: string; url: string }>): {
  subject: string;
  text: string;
  html: string;
} {
  const subject = "Sign in to the QM app";
  const text = [
    subject,
    "",
    "Open a link below on the Mac where you asked to sign in. Each link works once, for the next 15 minutes.",
    "",
    ...links.map((link) => `${link.name}: ${link.url}`),
    "",
    "If you didn't ask to sign in, you can ignore this email.",
  ].join("\n");
  const buttons = links
    .map(
      (link) =>
        `<p style="margin:0 0 12px"><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;font-weight:600;padding:13px 22px;border-radius:10px">Open ${escapeHtml(link.name)} in QM</a></p>`,
    )
    .join("");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#f5f5f5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#ffffff;border:1px solid #e5e5e5;border-radius:16px;padding:32px;font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0a0a0a">
<tr><td>
<h1 style="margin:0 0 10px;font-size:20px;font-weight:600">${escapeHtml(subject)}</h1>
<p style="margin:0 0 24px;color:#525252">Open this on the Mac where you asked to sign in. The link works once, for the next 15 minutes.</p>
${buttons}
<p style="margin:12px 0 0;color:#737373;font-size:13px">If you didn't ask to sign in, you can ignore this email.</p>
</td></tr></table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

async function deliver(ctx: ApiCtx, email: string, challenge: string, state: string): Promise<void> {
  const { deps } = ctx;
  const now = Date.now();
  const window = Math.floor(now / 60_000);
  const key = createHash("sha256").update(email).digest("hex");
  if (!(await deps.replayDedupe.claim(`desktop-email:${key}:${window}`, (window + 2) * 60_000))) return;
  const workspaces = await workspacesFor(ctx, email);
  if (workspaces.length === 0 || !deps.inviteMailer || !deps.portalUrl || !deps.portalIdentitySecret) return;
  const portal = trimTrailingSlashes(deps.portalUrl);
  const secret = deps.portalIdentitySecret;
  const links = await Promise.all(
    workspaces.map(async ({ tenant, name }) => ({
      name,
      url: `${portal}/auth/desktop/link#token=${encodeURIComponent(
        await mintSignedPayload(
          {
            purpose: "desktop-email",
            email,
            org: orgScope(deps),
            t: tenant,
            aud: portal,
            challenge,
            state,
            iat: now,
            exp: now + LINK_TTL_MS,
            jti: randomUUID(),
          },
          secret,
        ),
      )}`,
    })),
  );
  await deps.inviteMailer.send({ to: email, ...renderDesktopSignInEmail(links) });
}

async function sendDesktopEmail(ctx: ApiCtx): Promise<void> {
  const { deps, res, body } = ctx;
  if (!deps.portalIdentitySecret || !deps.portalUrl || !deps.inviteMailer)
    return sendJson(res, 503, { error: "not_configured" });
  const b = isObj(body) ? body : {};
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!validEmail(email) || !challenge(b.challenge) || !challenge(b.state))
    return sendJson(res, 400, { error: "bad_request" });
  sendJson(res, 202, { ok: true });
  await deliver(ctx, email, b.challenge, b.state).catch((error: unknown) =>
    reportFailure("desktop sign-in email", error),
  );
}

async function redeemDesktopEmail(ctx: ApiCtx): Promise<void> {
  const { deps, res, body } = ctx;
  if (!deps.portalIdentitySecret || !deps.portalUrl) return sendJson(res, 503, { error: "not_configured" });
  const token = isObj(body) && typeof body.token === "string" ? body.token : "";
  const claims = token.length <= 4096 ? await verifySignedPayload(token, deps.portalIdentitySecret) : null;
  const now = Date.now();
  if (
    !isObj(claims) ||
    claims.purpose !== "desktop-email" ||
    claims.org !== orgScope(deps) ||
    !isTenantId(claims.t) ||
    claims.aud !== trimTrailingSlashes(deps.portalUrl) ||
    typeof claims.email !== "string" ||
    !challenge(claims.challenge) ||
    !challenge(claims.state) ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number" ||
    !Number.isSafeInteger(claims.iat) ||
    !Number.isSafeInteger(claims.exp) ||
    claims.iat > now + 5000 ||
    claims.exp <= now ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > LINK_TTL_MS ||
    typeof claims.jti !== "string" ||
    !/^[a-f0-9-]{36}$/.test(claims.jti)
  )
    return sendJson(res, 400, { error: "invalid_link" });
  const { email, t, challenge: linkChallenge, state, jti, exp } = claims;
  if (!(await workspacesFor(ctx, email)).some(({ tenant }) => tenant === t))
    return sendJson(res, 403, { error: "not_allowed" });
  if (!(await deps.replayDedupe.claim(`desktop-email-link:${jti}`, exp)))
    return sendJson(res, 400, { error: "link_used" });
  return inTenant(t, async (bound) => {
    audit(
      { deps, tenant: bound, actor: ctx.actor },
      { principalId: email, action: "user.desktop_email.redeem", resource: email, scopeLabel: orgScope(deps) },
    );
    return sendJson(res, 200, { email, tenant: bound.id, challenge: linkChallenge, state });
  });
}

export const desktopEmailRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/auth/desktop-email/send",
    actor: "system",
    auth: "source",
    tenant: "optional",
    handle: sendDesktopEmail,
  },
  {
    method: "POST",
    path: "/v1/auth/desktop-email/redeem",
    actor: "system",
    auth: "source",
    tenant: "optional",
    handle: redeemDesktopEmail,
  },
];
