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
  const refused = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () =>
    Response.json({ name: message.to, message: message.text }, { status: 401 }),
  );
  await assert.rejects(refused.send(message), { message: "HTTP 401 — see https://resend.com/logs" });
  for (const [name, reason, status, expected] of [
    ["validation_error", `You can only send testing emails to ${message.to}`, 403, "validation_error"],
    ["daily_quota_exceeded", message.to, 429, "daily_quota_exceeded"],
  ] as const) {
    const failed = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () =>
      Response.json({ name, message: reason }, { status }),
    );
    await assert.rejects(failed.send(message), {
      message: `HTTP ${status} (${expected}) — see https://resend.com/logs`,
    });
  }
  const invalid = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () => Response.json(null));
  await assert.rejects(invalid.send(message), { message: "Invalid Resend response (HTTP 200)" });
  const unreadable = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () => new Response("not JSON"));
  assert.equal(await unreadable.send(message), "");
  for (const body of [{}, { id: "  " }, { id: 123 }]) {
    const unconfirmed = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () => Response.json(body));
    assert.equal(await unconfirmed.send(message), "");
  }
  const transport = new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
  const offline = resendMailer(cfg.resendApiKey, cfg.emailFrom, async () => {
    throw transport;
  });
  await assert.rejects(offline.send(message), (e) => e === transport);
});
