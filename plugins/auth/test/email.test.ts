import test from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "../src/config.ts";
import { resendMailer } from "../../chassis/src/resend.ts";
import { mailerFor, renderSignInEmail } from "../src/email.ts";
import { testEnv } from "./helpers.ts";

const cfg = readConfig(testEnv());

test("no mailer is created with missing or incomplete email configuration", () => {
  for (const transport of ["resend", "smtp"]) {
    assert.equal(
      mailerFor(
        readConfig(testEnv({ AUTH_EMAIL_TRANSPORT: transport, AUTH_EMAIL_FROM: undefined, RESEND_API_KEY: undefined })),
      ),
      null,
    );
    const complete = {
      AUTH_EMAIL_TRANSPORT: transport,
      SMTP_HOST: "smtp.example.com",
      SMTP_USERNAME: "u",
      SMTP_PASSWORD: "p",
    };
    const credentials = transport === "resend" ? ["RESEND_API_KEY"] : ["SMTP_HOST", "SMTP_USERNAME", "SMTP_PASSWORD"];
    for (const name of ["AUTH_EMAIL_FROM", ...credentials]) {
      assert.equal(mailerFor(readConfig(testEnv({ ...complete, [name]: undefined }))), null, `${transport}: ${name}`);
    }
  }
});

test("the sign-in email carries the link once in both alternatives and never a bare secret", () => {
  const message = renderSignInEmail({
    to: "admin@example.com",
    brandName: "qm",
    link: "https://agent.example.test/idp/verify?token=abc.def.ghi",
    ttlMinutes: 15,
  });
  assert.equal(message.subject, "Sign in to qm");
  assert.match(message.text, /https:\/\/agent\.example\.test\/idp\/verify\?token=abc\.def\.ghi/);
  assert.match(message.html, /href="https:\/\/agent\.example\.test\/idp\/verify\?token=abc\.def\.ghi"/);
  assert.match(message.text, /works once and expires in 15 minutes/);
});

test("the link is HTML-escaped so a crafted token cannot break out of the anchor", () => {
  const message = renderSignInEmail({
    to: "admin@example.com",
    brandName: "<script>",
    link: 'https://x.test/verify?token=a"><script>alert(1)</script>',
    ttlMinutes: 5,
  });
  assert.ok(!message.html.includes("<script>alert(1)</script>"));
  assert.ok(!message.html.includes("<script> ·"));
  assert.match(message.html, /&lt;script&gt;/);
});

test("the Resend transport reports the provider's message id and surfaces refusals", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const ok = resendMailer(cfg.resendApiKey, cfg.emailFrom, (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: "re_123" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch);
  assert.equal(await ok.send({ to: "admin@example.com", subject: "s", text: "t", html: "<p>h</p>" }), "re_123");
  assert.equal(calls[0]!.url, "https://api.resend.com/emails");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer re_test_key");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    from: "qm <no-reply@example.com>",
    to: ["admin@example.com"],
    subject: "s",
    text: "t",
    html: "<p>h</p>",
  });

  const message = { to: "a@b.test", subject: "s", text: "t", html: "h" };
  for (const [reason, category] of [
    ["The example.test domain is not verified.", "domain_not_verified"],
    [`You can only send testing emails to your own email address (${message.to}).`, "testing_only"],
    ["You have reached the inboxes included in your plan.", "inbox_limit"],
    ["Your team has 52,310 contacts, above your plan's limit of 50,000.", "contact_limit"],
    ["The example.test domain has been registered already.", "domain_already_registered"],
    ["API key is invalid", "invalid_api_key"],
    [message.to, "validation_error"],
  ] as const) {
    const status = category === "invalid_api_key" ? 401 : 403;
    const refused = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () =>
      Response.json({ name: "validation_error", message: reason }, { status }),
    );
    await assert.rejects(refused.send(message), { message: `HTTP ${status} (${category})` });
  }
  for (const [name, status] of [
    ["rate_limit_exceeded", 429],
    ["email_above_quota", 403],
    ["invalid_parameter", 422],
    ["dns_lookup_failed", 503],
  ] as const) {
    const failed = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () =>
      Response.json({ name, message: message.to }, { status }),
    );
    await assert.rejects(failed.send(message), { message: `HTTP ${status} (${name})` });
  }
  for (const code of ["ECONNRESET", "ERR_TLS_CERT_ALTNAME_INVALID", message.to]) {
    const offline = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () => {
      throw new TypeError(message.text, { cause: { code } });
    });
    await assert.rejects(offline.send(message), { message: code === message.to ? "TypeError" : code });
  }
});
