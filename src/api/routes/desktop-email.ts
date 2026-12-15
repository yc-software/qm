import { createHash } from "node:crypto";
import { escapeHtml } from "../../../plugins/chassis/src/http.ts";
import { validEmail } from "../../identity/external-members.ts";
import { inTenant } from "../../tenants/claim.ts";
import { reportFailure } from "../../util/errors.ts";
import { trimTrailingSlashes } from "../../util/text.ts";
import { sendJson } from "../http.ts";
import { admission } from "./auth-broker.ts";
import { type ApiCtx, type Route } from "./route.ts";
import { isObj } from "./shared.ts";

const challenge = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

async function admitted(ctx: ApiCtx, email: string): Promise<boolean> {
  const tenants = ctx.deps.directory.tenantsForEmail;
  const allowed = ({ allowed, appOnly }: { allowed: boolean; appOnly?: true }) => allowed && !appOnly;
  if (ctx.tenant || !tenants) return allowed(await admission(ctx, email));
  for (const { id } of await tenants(email))
    if (allowed(await inTenant(id, (tenant) => admission({ ...ctx, tenant }, email, true)))) return true;
  return false;
}

function renderDesktopSignInEmail(url: string): { subject: string; text: string; html: string } {
  const subject = "Sign in to the QM app";
  const note = "Open this link on the Mac where you asked to sign in. It works for the next 15 minutes.";
  const text = [subject, "", note, "", url, "", "If you didn't ask to sign in, you can ignore this email."].join("\n");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#f5f5f5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#ffffff;border:1px solid #e5e5e5;border-radius:16px;padding:32px;font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0a0a0a">
<tr><td>
<h1 style="margin:0 0 10px;font-size:20px;font-weight:600">${escapeHtml(subject)}</h1>
<p style="margin:0 0 24px;color:#525252">${escapeHtml(note)}</p>
<p style="margin:0 0 24px"><a href="${escapeHtml(url)}" style="display:inline-block;background:#0a0a0a;color:#ffffff;text-decoration:none;font-weight:600;padding:13px 22px;border-radius:10px">Open QM</a></p>
<p style="margin:0;color:#737373;font-size:13px">If you didn't ask to sign in, you can ignore this email.</p>
</td></tr></table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

async function deliver(ctx: ApiCtx, email: string, proof: string, state: string): Promise<void> {
  const { deps } = ctx;
  const window = Math.floor(Date.now() / 60_000);
  const key = createHash("sha256").update(email).digest("hex");
  if (!(await deps.replayDedupe.claim(`desktop-email:${key}:${window}`, (window + 2) * 60_000))) return;
  if (!deps.inviteMailer || !deps.portalUrl || !(await admitted(ctx, email))) return;
  const link = new URL("/auth/desktop", trimTrailingSlashes(deps.portalUrl));
  link.searchParams.set("challenge", proof);
  link.searchParams.set("state", state);
  await deps.inviteMailer.send({ to: email, ...renderDesktopSignInEmail(link.href) });
}

async function sendDesktopEmail(ctx: ApiCtx): Promise<void> {
  const { deps, res, body } = ctx;
  if (!deps.portalUrl || !deps.inviteMailer) return sendJson(res, 503, { error: "not_configured" });
  const b = isObj(body) ? body : {};
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!validEmail(email) || !challenge(b.challenge) || !challenge(b.state))
    return sendJson(res, 400, { error: "bad_request" });
  sendJson(res, 202, { ok: true });
  await deliver(ctx, email, b.challenge, b.state).catch((error: unknown) =>
    reportFailure("desktop sign-in email", error),
  );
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
];
