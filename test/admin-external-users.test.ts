import { storeMembers, testMember } from "./support/directory-fixtures.ts";
import { randomUUID } from "node:crypto";
import { signedHeaders, withSourceAuthNonce } from "../plugins/chassis/src/core-client.ts";
import { mintSignedPayload, verifySignedPayload } from "../src/auth/signed-token.ts";
import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer, createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { INVITE_EMAIL_NOT_CONFIGURED, renderInviteEmail } from "../src/admin/invite-email.ts";
import { resendMailer, type Mailer } from "../plugins/chassis/src/resend.ts";
import { adminStatusFromGrants } from "../src/admin/admin-service.ts";
import { coreEmailAdmission } from "../plugins/chassis/src/external-members.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { scopeId, type TurnRequest, personalScope } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { withTenant } from "../src/tenants/context.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";

const ALICE = "admin-alice@default-org";
const NOBODY = "user-uma@default-org";
const SECRET = "external-users-test-secret".repeat(2);
const PORTAL = "https://portal.example.com";
const ORG = scopeId("org", "default-org");
const DAY_MS = 24 * 60 * 60 * 1000;
const externalMember = (
  email: string,
  expiresAt: number,
  fields: { role?: "member" | "org_admin"; invitedBy?: string } = {},
) => ({
  email,
  role: "member" as const,
  expiresAt,
  invitedBy: "admin-alice",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...fields,
});

type Sent = { to: string; subject: string; text: string; html: string };

function stubMailer(): { sent: Sent[]; mailer: Mailer } {
  const sent: Sent[] = [];
  return {
    sent,
    mailer: {
      async send(message) {
        sent.push(message);
        return "msg-1";
      },
    },
  };
}

function start(
  opts: { mailer?: Mailer; signed?: boolean; emailAuthDomain?: string; emailAuthPrincipals?: string[] } = {},
) {
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "admin-external-users-")),
      ...(opts.signed ? { signingSecret: SECRET } : {}),
    }),
  );
  const deps = {
    ...testCore(built),
    portalUrl: PORTAL,
    portalIdentitySecret: SECRET,
    brandingDefault: { selfLabel: "Acme Bot" },
    ...(opts.mailer ? { inviteMailer: opts.mailer } : {}),
    ...(opts.emailAuthDomain ? { emailAuthDomain: opts.emailAuthDomain } : {}),
    ...(opts.emailAuthPrincipals ? { emailAuthPrincipals: opts.emailAuthPrincipals } : {}),
  };
  const server = opts.signed
    ? createServer(built.app, { ...deps, signingSecret: SECRET, runs: liveRunStore() })
    : createInsecureTestServer(built.app, deps);
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const invite = (base: string, body: unknown, headers: Record<string, string> = { "x-admin-actor": ALICE }) =>
  fetch(`${base}/v1/admin/external-users`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const revoke = (base: string, email: string, headers: Record<string, string> = { "x-admin-actor": ALICE }) =>
  fetch(`${base}/v1/admin/external-users/${encodeURIComponent(email)}`, { method: "DELETE", headers });
const roster = async (base: string, headers: Record<string, string> = { "x-admin-actor": ALICE }): Promise<any> =>
  (await fetch(`${base}/v1/admin/users`, { headers })).json();

const capFor = (actorId: string) =>
  mintCapabilityToken(
    {
      actorId,
      scopeId: scopeId("personal", actorId),
      aud: CONTROL_PLANE_AUD,
      ...liveRunClaims(actorId),
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
    SECRET,
  );

test("broker admission preserves configured email members without external invitations", async (t) => {
  const s = start({ signed: true, emailAuthDomain: "corp.example", emailAuthPrincipals: ["ops@allowed.example"] });
  t.after(s.close);
  for (const email of ["Ops@Allowed.example", "person@corp.example"]) {
    assert.equal(s.built.identity.externalMember(email), undefined);
    assert.deepEqual(await coreEmailAdmission(s.base, SECRET, email), { allowed: true });
  }
  for (const email of ["stranger@allowed.example", "person@othercorp.example", "person@corp.example.attacker.test"]) {
    assert.deepEqual(await coreEmailAdmission(s.base, SECRET, email), { allowed: false });
  }
  await s.built.identity.deactivate("ops@allowed.example");
  assert.deepEqual(await coreEmailAdmission(s.base, SECRET, "ops@allowed.example"), { allowed: false });
  await s.built.identity.putExternalMember(externalMember("person@corp.example", Date.now() - 1));
  assert.deepEqual(await coreEmailAdmission(s.base, SECRET, "person@corp.example"), { allowed: false });
});

test("inviting an external user stores the record, lists it as active, audits, and reports the missing mailer", async () => {
  const s = start();
  try {
    const expiresAt = new Date(Date.now() + 30 * DAY_MS).toISOString();
    const r = await invite(s.base, { email: "  Pat@Partner.example  ", expiresAt });
    assert.equal(r.status, 200);
    const d: any = await r.json();
    assert.equal(d.ok, true);
    assert.equal(d.created, true);
    assert.equal(d.member.email, "pat@partner.example");
    assert.equal(d.member.role, "member");
    assert.equal(d.member.invitedBy, "admin-alice");
    assert.equal(d.member.expiresAt, Date.parse(expiresAt));
    assert.equal(d.emailSent, false);
    assert.equal(d.emailProblem, INVITE_EMAIL_NOT_CONFIGURED);
    assert.equal(d.signInUrl, `${PORTAL}/auth/login`);

    const list = await roster(s.base);
    assert.deepEqual(list.inviteEmail, {
      configured: false,
      problem: INVITE_EMAIL_NOT_CONFIGURED,
      signInUrl: `${PORTAL}/auth/login`,
    });
    assert.equal(list.externalUsers.length, 1);
    assert.equal(list.externalUsers[0].email, "pat@partner.example");
    assert.equal(list.externalUsers[0].status, "active");
    assert.ok(!list.users.some((u: any) => u.principalId === "pat@partner.example"), "not folded into users");

    const again = await invite(s.base, { email: "pat@partner.example", expiresAt: Date.now() + 60 * DAY_MS });
    const updated: any = await again.json();
    assert.equal(updated.created, false);
    assert.equal(updated.signInUrl, `${PORTAL}/auth/login`);
    assert.equal(updated.member.createdAt, d.member.createdAt);
    assert.equal(updated.member.inviteId, d.member.inviteId, "an update keeps the emailed link valid");
    assert.equal(updated.emailSent, false);
    assert.equal(updated.emailProblem, undefined, "an update does not retry the invitation email");

    const events = await s.built.auditLog.events(tenant);
    assert.ok(events.some((e) => e.action === "external_user.invite" && e.resource === "pat@partner.example"));
    assert.ok(events.some((e) => e.action === "external_user.update" && e.resource === "pat@partner.example"));

    assert.equal((await invite(s.base, { email: "x@y.example", expiresAt }, { "x-admin-actor": NOBODY })).status, 403);
  } finally {
    await s.close();
  }
});

test("role org_admin grants admin; member revokes it; DELETE drops the grant and expires the record", async () => {
  const s = start();
  try {
    const expiresAt = Date.now() + 7 * DAY_MS;
    const isAdmin = async (email: string) =>
      adminStatusFromGrants(await s.built.admin.listGrants(tenant), email).isAdmin;

    assert.equal((await invite(s.base, { email: "boss@partner.example", role: "org_admin", expiresAt })).status, 200);
    assert.equal(await isAdmin("boss@partner.example"), true);

    assert.equal((await invite(s.base, { email: "boss@partner.example", role: "member", expiresAt })).status, 200);
    assert.equal(await isAdmin("boss@partner.example"), false);

    assert.equal((await invite(s.base, { email: "boss@partner.example", role: "org_admin", expiresAt })).status, 200);
    assert.equal(await isAdmin("boss@partner.example"), true);
    assert.equal(s.built.identity.classify("boss@partner.example").type, "internal");

    const gone = await revoke(s.base, "Boss@Partner.example");
    assert.equal(gone.status, 200);
    assert.equal(await isAdmin("boss@partner.example"), false);
    assert.equal(
      s.built.identity.classify("boss@partner.example").type,
      "guest",
      "a revoked external loses access now",
    );
    const tomb = s.built.identity.externalMember("boss@partner.example");
    assert.equal(tomb?.role, "member");
    assert.ok(typeof tomb?.expiresAt === "number" && tomb.expiresAt <= Date.now());
    assert.deepEqual(
      (await roster(s.base)).externalUsers.map((m: any) => [m.email, m.status]),
      [["boss@partner.example", "expired"]],
    );
    const events = await s.built.auditLog.events(tenant);
    assert.ok(events.some((e) => e.action === "external_user.revoke"));
    assert.deepEqual(
      events.filter((e) => e.action === "grant.create" || e.action === "grant.revoke").map((e) => e.action),
      ["grant.create", "grant.revoke", "grant.create", "grant.revoke"],
    );

    const again: any = await (await revoke(s.base, "boss@partner.example")).json();
    assert.deepEqual(again, { ok: true, removed: false }, "revoking again is a no-op until a day has passed");
    assert.equal((await revoke(s.base, "nobody@partner.example")).status, 404);

    const back = await invite(s.base, { email: "boss@partner.example", expiresAt });
    assert.equal(((await back.json()) as any).created, false);
    assert.equal(s.built.identity.classify("boss@partner.example").type, "internal", "a new expiry readmits them");

    await s.built.identity.putExternalMember(externalMember("old@partner.example", Date.now() - 2 * DAY_MS));
    const forgotten: any = await (await revoke(s.base, "old@partner.example")).json();
    assert.deepEqual(forgotten, { ok: true, removed: true });
    assert.equal(s.built.identity.externalMember("old@partner.example"), undefined);
    assert.ok((await s.built.auditLog.events(tenant)).some((e) => e.action === "external_user.forget"));
  } finally {
    await s.close();
  }
});

test("an address that already belongs to an org member cannot be invited", async () => {
  const s = start({ emailAuthDomain: "corp.example", emailAuthPrincipals: ["ops@allowed.example"] });
  try {
    const expiresAt = Date.now() + DAY_MS;
    const alice = s.built.admin.resolveActor(ALICE)!;
    for (const principalId of ["ceo@other.example", "anyone@corp.example"])
      await s.built.admin.createGrant(tenant, alice, { principalId, role: "org_admin", scopeId: ORG });
    await storeMembers(s.built.directory, [testMember("dana@slack.example", "Dana")]);
    const dm: TurnRequest = {
      surface: "test",
      actor: { externalId: "seen@elsewhere.example" },
      conversation: { kind: "dm", threadRef: "dm:seen:t1" },
      text: "hello",
    };
    assert.equal((await s.built.app.turn(dm)).status, "ok");

    for (const email of [
      "ceo@other.example",
      "Dana@Slack.example",
      "anyone@corp.example",
      "Ops@Allowed.example",
      "seen@elsewhere.example",
    ]) {
      const r = await invite(s.base, { email, expiresAt });
      assert.equal(r.status, 409, email);
      const expected = email.startsWith("ceo") ? /Revoke the role, invite them/ : /already belongs to a member.*grant/s;
      assert.match(((await r.json()) as any).message, expected);
      assert.equal(s.built.identity.externalMember(email), undefined, email);
    }
    assert.equal(adminStatusFromGrants(await s.built.admin.listGrants(tenant), "ceo@other.example").isAdmin, true);
    assert.deepEqual((await roster(s.base)).externalUsers, []);

    assert.equal((await invite(s.base, { email: "pat@partner.example", expiresAt })).status, 200);
    await storeMembers(s.built.directory, [testMember("pat@partner.example", "Pat")]);
    const resend = await invite(s.base, { email: "pat@partner.example", expiresAt, resendInvite: true });
    assert.equal(resend.status, 200, "an invited guest synced into the directory can still be re-invited");
    await s.built.admin.createGrant(tenant, alice, {
      principalId: "pat@partner.example",
      role: "org_admin",
      scopeId: ORG,
    });
    const extend = await invite(s.base, { email: "pat@partner.example", expiresAt: expiresAt + DAY_MS });
    assert.equal(extend.status, 409, "a member record cannot silently carry an independently granted admin role");
    assert.match(((await extend.json()) as any).message, /holds an org admin grant/);
    const del = await revoke(s.base, "pat@partner.example");
    assert.equal(del.status, 409);
    assert.equal(adminStatusFromGrants(await s.built.admin.listGrants(tenant), "pat@partner.example").isAdmin, true);
    assert.equal(s.built.identity.classify("pat@partner.example").type, "internal");

    const adopt: any = await (
      await invite(s.base, { email: "pat@partner.example", role: "org_admin", expiresAt: expiresAt + DAY_MS })
    ).json();
    assert.equal(adopt.member.role, "org_admin", "re-inviting with role org_admin adopts the grant");
    const grantAudits = (await s.built.auditLog.events(tenant)).filter(
      (e) => e.resource === "pat@partner.example/org_admin",
    );
    assert.deepEqual(grantAudits, [], "adopting an existing grant creates nothing");
    assert.equal((await revoke(s.base, "pat@partner.example")).status, 200);
    assert.equal(adminStatusFromGrants(await s.built.admin.listGrants(tenant), "pat@partner.example").isAdmin, false);
  } finally {
    await s.close();
  }
});

test("an expired external org admin no longer passes the admin authorizer", async () => {
  const s = start();
  try {
    assert.equal(
      (await invite(s.base, { email: "boss@partner.example", role: "org_admin", expiresAt: Date.now() + DAY_MS }))
        .status,
      200,
    );
    const boss = { "x-admin-actor": "boss@partner.example@default-org" };
    assert.equal((await fetch(`${s.base}/v1/admin/users`, { headers: boss })).status, 200);
    const record = s.built.identity.externalMember("boss@partner.example")!;
    await s.built.identity.putExternalMember({ ...record, expiresAt: Date.now() - 1 });
    const denied = await fetch(`${s.base}/v1/admin/users`, { headers: boss });
    assert.equal(denied.status, 403);
    assert.match(((await denied.json()) as any).message, /no longer active/);
    const who: any = await (await fetch(`${s.base}/v1/admin/whoami`, { headers: boss })).json();
    assert.equal(who.isAdmin, false);
  } finally {
    await s.close();
  }
});

test("revoking the last org admin is refused and leaves the external record untouched", async () => {
  const s = start();
  try {
    const expiresAt = Date.now() + DAY_MS;
    assert.equal((await invite(s.base, { email: "boss@partner.example", role: "org_admin", expiresAt })).status, 200);
    const alice = s.built.admin.resolveActor(ALICE)!;
    await s.built.admin.revokeGrant(tenant, alice, "admin-bob", ORG, "org_admin");
    await s.built.admin.revokeGrant(tenant, alice, "admin-alice", ORG, "org_admin");

    const boss = { "x-admin-actor": "boss@partner.example@default-org" };
    const r = await revoke(s.base, "boss@partner.example", boss);
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as any).message, /last org admin/);
    const kept = s.built.identity.externalMember("boss@partner.example");
    assert.equal(kept?.role, "org_admin");
    assert.equal(kept?.expiresAt, expiresAt);
    assert.ok(!(await s.built.auditLog.events(tenant)).some((e) => e.action === "external_user.revoke"));

    const demote = await invite(s.base, { email: "boss@partner.example", role: "member", expiresAt }, boss);
    assert.equal(demote.status, 400);
    assert.equal(s.built.identity.externalMember("boss@partner.example")?.role, "org_admin");
  } finally {
    await s.close();
  }
});

test("invite validation: past expiry, missing expiry, bad email, and bad role are 400", async () => {
  const s = start();
  try {
    const cases: unknown[] = [
      { email: "a@b.example", expiresAt: Date.now() - 1000 },
      { email: "a@b.example" },
      { email: "a@b.example", expiresAt: "not a date" },
      { email: "not-an-email", expiresAt: Date.now() + DAY_MS },
      { email: "a@b.example", role: "superuser", expiresAt: Date.now() + DAY_MS },
    ];
    for (const body of cases) {
      const r = await invite(s.base, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(((await r.json()) as any).error, "bad_request");
    }
    assert.deepEqual((await roster(s.base)).externalUsers, []);

    const dated: any = await (await invite(s.base, { email: "a@b.example", expiresAt: "2031-03-04" })).json();
    assert.equal(dated.member.expiresAt, Date.UTC(2031, 2, 4, 23, 59, 59, 999), "a bare date ends that day, UTC");
  } finally {
    await s.close();
  }
});

test("with a mailer the invitation goes out carrying the sign-in URL and brand; a send failure still saves the record", async () => {
  const ok = stubMailer();
  const s = start({ mailer: ok.mailer });
  try {
    const expiresAt = Date.now() + 14 * DAY_MS;
    const r: any = await (await invite(s.base, { email: "pat@partner.example", expiresAt })).json();
    assert.equal(r.emailSent, true);
    assert.equal(r.emailProblem, undefined);
    assert.equal(ok.sent.length, 1);
    assert.equal(ok.sent[0]!.to, "pat@partner.example");
    assert.match(ok.sent[0]!.subject, /invited to Acme Bot/);
    assert.ok(ok.sent[0]!.text.includes(`${PORTAL}/auth/invite#token=`));
    assert.match(ok.sent[0]!.text, /admin-alice/);
    assert.match(ok.sent[0]!.html, /Acme Bot/);
    assert.equal((await roster(s.base)).inviteEmail.configured, true);

    const resent: any = await (
      await invite(s.base, { email: "pat@partner.example", expiresAt, resendInvite: true })
    ).json();
    assert.equal(resent.emailSent, true);
    assert.equal(ok.sent.length, 2);

    assert.equal((await revoke(s.base, "pat@partner.example")).status, 200);
    const readmit: any = await (await invite(s.base, { email: "pat@partner.example", expiresAt })).json();
    assert.equal(readmit.created, false);
    assert.equal(readmit.emailSent, true, "readmitting a revoked address sends the invitation again");
    assert.equal(ok.sent.length, 3);
    const extend: any = await (
      await invite(s.base, { email: "pat@partner.example", expiresAt: expiresAt + DAY_MS })
    ).json();
    assert.equal(extend.emailSent, false, "extending an active member sends nothing");
    assert.equal(ok.sent.length, 3);
  } finally {
    await s.close();
  }

  let refusedText = "";
  const mailer = resendMailer("test", "invite@corp.example", async (_, init) => {
    refusedText = JSON.parse(String(init?.body)).text;
    return Response.json({ name: init?.body, message: init?.body }, { status: 403 });
  });
  const f = start({ mailer });
  try {
    const r: any = await (
      await invite(f.base, { email: "sam@partner.example", expiresAt: Date.now() + DAY_MS })
    ).json();
    assert.equal(r.ok, true);
    assert.equal(r.emailSent, false);
    assert.equal(r.emailProblem, "Invitation email delivery failed: HTTP 403 — see https://resend.com/logs");
    assert.equal(r.signInUrl, `${PORTAL}/auth/login`);
    assert.equal(f.built.identity.externalMember("sam@partner.example")?.role, "member");
    const rejected = await fetch(`${f.base}/v1/auth/invitations/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: invitationToken(refusedText) }),
    });
    assert.deepEqual(await rejected.json(), { error: "invitation_used" });
  } finally {
    await f.close();
  }
});

test("an invitation needs provider acceptance and a durable receipt", async (t) => {
  let token = "";
  let receipt = "";
  let pendingStatus = 0;
  const s = start({
    mailer: {
      async send(message) {
        token = invitationToken(message.text);
        pendingStatus = (await redeem()).status;
        if (receipt === "offline") throw Object.assign(new Error(message.text), { code: "ECONNRESET" });
        if (receipt === "dns") throw new TypeError(message.text, { cause: { code: "ENOTFOUND" } });
        return receipt;
      },
    },
  });
  t.after(s.close);
  const redeem = () =>
    fetch(`${s.base}/v1/auth/invitations/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const send = () =>
    invite(s.base, { email: "waiting@partner.example", expiresAt: Date.now() + DAY_MS, resendInvite: true });
  const missing = (await (await send()).json()) as any;
  assert.equal(pendingStatus, 400);
  assert.equal(missing.emailSent, false);
  assert.equal((await redeem()).status, 400);
  receipt = "offline";
  const offline = (await (await send()).json()) as any;
  assert.equal(offline.emailProblem, "Invitation email delivery failed: Error ECONNRESET");
  assert.equal((await redeem()).status, 400);
  receipt = "dns";
  assert.partialDeepStrictEqual(await (await send()).json(), {
    emailSent: false,
    emailProblem: "Invitation email delivery failed: ENOTFOUND",
  });
  receipt = "msg-1";
  t.mock.method(s.built.invitationReceipts, "record", async () => {
    throw Object.assign(new Error("write failed"), { code: "ECONNRESET" });
  });
  const failed = (await (await send()).json()) as any;
  assert.equal(failed.signInUrl, `${PORTAL}/auth/login`);
  assert.match(failed.emailProblem, /activation failed/);
  assert.equal((await redeem()).status, 400);
});

test("renderInviteEmail escapes HTML and names the sign-in URL and expiry", () => {
  const mail = renderInviteEmail({
    to: "pat@partner.example",
    brandName: "<Acme>",
    invitedBy: "admin-alice",
    signInUrl: "https://portal.example.com/auth/login",
    expiresAt: Date.UTC(2030, 0, 2),
  });
  assert.equal(mail.subject, "You've been invited to <Acme>");
  assert.match(mail.html, /&lt;Acme&gt;/);
  assert.doesNotMatch(mail.html, /<Acme>/);
  assert.match(mail.text, /https:\/\/portal\.example\.com\/auth\/login/);
  assert.match(mail.text, /02 Jan 2030/);
});

test("an agent token may invite a member but never grant, demote, or revoke an org_admin external", async () => {
  const s = start({ signed: true });
  try {
    const cap = { "x-agent-capability": await capFor("admin-alice") };
    const expiresAt = Date.now() + DAY_MS;

    const member = await invite(s.base, { email: "pat@partner.example", expiresAt }, cap);
    assert.equal(member.status, 200);
    const invited: any = await member.json();
    assert.equal(invited.member.invitedBy, "admin-alice");
    assert.equal(invited.signInUrl, `${PORTAL}/auth/login`, "an agent never receives a sign-in link");

    const promote = await invite(s.base, { email: "boss@partner.example", role: "org_admin", expiresAt }, cap);
    assert.equal(promote.status, 403);
    assert.match(((await promote.json()) as any).message, /admin\/grants/);
    assert.equal(s.built.identity.externalMember("boss@partner.example"), undefined);

    await s.built.identity.putExternalMember(
      externalMember("boss@partner.example", expiresAt, { role: "org_admin", invitedBy: "admin-bob" }),
    );
    const alice = s.built.admin.resolveActor(ALICE)!;
    await s.built.admin.createGrant(tenant, alice, {
      principalId: "boss@partner.example",
      role: "org_admin",
      scopeId: ORG,
    });
    const demote = await invite(s.base, { email: "boss@partner.example", role: "member", expiresAt }, cap);
    assert.equal(demote.status, 403);
    const del = await revoke(s.base, "boss@partner.example", cap);
    assert.equal(del.status, 403);
    assert.match(((await del.json()) as any).message, /admin\/grants/);
    assert.equal(s.built.identity.externalMember("boss@partner.example")?.role, "org_admin");
    await s.built.admin.revokeGrant(tenant, alice, "boss@partner.example", ORG, "org_admin");
    assert.equal((await revoke(s.base, "boss@partner.example", cap)).status, 200, "the grant call clears the way");

    assert.equal((await revoke(s.base, "pat@partner.example", cap)).status, 200);
    assert.equal(s.built.identity.classify("pat@partner.example").type, "guest");

    await s.built.admin.createGrant(tenant, alice, {
      principalId: "ceo@corp.example",
      role: "org_admin",
      scopeId: ORG,
    });
    const demoteViaInvite = await invite(s.base, { email: "ceo@corp.example", role: "member", expiresAt }, cap);
    assert.equal(demoteViaInvite.status, 409);
    assert.equal(adminStatusFromGrants(await s.built.admin.listGrants(tenant), "ceo@corp.example").isAdmin, true);
    assert.equal(s.built.identity.externalMember("ceo@corp.example"), undefined);

    await s.built.identity.putExternalMember(
      externalMember("promoted@partner.example", expiresAt, { invitedBy: "admin-bob" }),
    );
    await s.built.admin.createGrant(tenant, alice, {
      principalId: "promoted@partner.example",
      role: "org_admin",
      scopeId: ORG,
    });
    for (const attempt of [
      revoke(s.base, "promoted@partner.example", cap),
      invite(s.base, { email: "promoted@partner.example", role: "member", expiresAt: expiresAt + DAY_MS }, cap),
    ]) {
      const r = await attempt;
      assert.equal(r.status, 403);
      assert.match(((await r.json()) as any).message, /admin\/grants/);
    }
    assert.equal(s.built.identity.classify("promoted@partner.example").type, "internal");
    assert.equal(
      adminStatusFromGrants(await s.built.admin.listGrants(tenant), "promoted@partner.example").isAdmin,
      true,
    );

    assert.equal((await invite(s.base, { email: "x@y.example", expiresAt }, { "x-admin-actor": ALICE })).status, 401);
  } finally {
    await s.close();
  }
});

test("expiry classifies an external as guest, and the signed broker check answers accordingly", async () => {
  const s = start({ signed: true });
  try {
    const now = Date.now();
    await s.built.identity.putExternalMember(externalMember("live@partner.example", now + DAY_MS));
    await s.built.identity.putExternalMember(externalMember("gone@partner.example", now - 1));
    assert.equal(s.built.identity.classify("live@partner.example").type, "internal");
    assert.equal(s.built.identity.classify("Gone@Partner.example").type, "guest");

    assert.deepEqual(await coreEmailAdmission(s.base, SECRET, "Live@Partner.example"), { allowed: true });
    assert.deepEqual(await coreEmailAdmission(s.base, SECRET, "gone@partner.example"), { allowed: false });
    assert.deepEqual(await coreEmailAdmission(s.base, SECRET, "stranger@partner.example"), { allowed: false });
    assert.deepEqual(await coreEmailAdmission(s.base, "wrong-secret".repeat(4), "live@partner.example"), {
      allowed: false,
    });
    assert.deepEqual(await coreEmailAdmission("http://127.0.0.1:1", SECRET, "live@partner.example"), {
      allowed: false,
    });
    const unsigned = await fetch(`${s.base}/v1/auth/broker/email-allowed?email=live%40partner.example`);
    assert.equal(unsigned.status, 401);

    await s.built.identity.deactivate("live@partner.example");
    assert.deepEqual(await coreEmailAdmission(s.base, SECRET, "live@partner.example"), { allowed: false });
    await s.built.identity.reactivate("live@partner.example");

    const list = await roster(s.base, { "x-agent-capability": await capFor("admin-alice") });
    assert.deepEqual(
      list.externalUsers.map((m: any) => [m.email, m.status]),
      [
        ["live@partner.example", "active"],
        ["gone@partner.example", "expired"],
      ],
    );
  } finally {
    await s.close();
  }
});

test("the directory resolves participants without loading every participant row", async (t) => {
  const s = start();
  t.after(s.close);
  for (const thread of ["first", "second"]) {
    const session = await s.built.sessions.getOrCreateByThread(thread, "dm", personalScope("alice"));
    await s.built.sessions.addParticipant(session.id, "alice");
    await s.built.sessions.addParticipant(session.id, "inactive");
  }
  await s.built.identity.deactivate("inactive");
  t.mock.method(s.built.sessions, "listParticipants", () => {
    throw new Error("Directory lookup must not load every participant row");
  });
  const alice = { principalId: "alice", displayName: "alice", type: "internal" };
  assert.deepEqual(await s.built.app.directoryMembers(), [alice]);
  assert.deepEqual(await s.built.app.directoryMember("alice"), alice);
  assert.deepEqual(await s.built.app.resolveRecipient("alice"), { kind: "one", member: alice });
  assert.equal(await s.built.app.directoryMember("inactive"), null);
});

test("the directory resolves an active external member and not an expired one", async () => {
  const s = start();
  try {
    const now = Date.now();
    await s.built.identity.putExternalMember(externalMember("live@partner.example", now + DAY_MS));
    await s.built.identity.putExternalMember(externalMember("gone@partner.example", now - 1));

    assert.deepEqual(await s.built.app.directoryMember("Live@Partner.example"), {
      principalId: "live@partner.example",
      displayName: "live@partner.example",
      type: "internal",
    });
    assert.equal(await s.built.app.directoryMember("gone@partner.example"), null);
    assert.equal((await s.built.app.resolveRecipient("live@partner.example")).kind, "one");
    assert.equal((await s.built.app.resolveRecipient("gone@partner.example")).kind, "none");
    assert.ok((await s.built.app.directoryMembers()).some((m) => m.principalId === "live@partner.example"));
    assert.ok(!(await s.built.app.directoryMembers()).some((m) => m.principalId === "gone@partner.example"));

    const hit = await fetch(`${s.base}/v1/admin/directory?q=${encodeURIComponent("live@partner.example")}`, {
      headers: { "x-admin-actor": ALICE },
    });
    assert.deepEqual(((await hit.json()) as any).members, [
      { principalId: "live@partner.example", displayName: "live@partner.example" },
    ]);
  } finally {
    await s.close();
  }
});

test("directory sync never deactivates an external member; manual deactivation still wins", async () => {
  const s = start();
  try {
    await s.built.identity.putExternalMember(externalMember("live@partner.example", Date.now() + DAY_MS));
    const outcome = await s.built.identity.recordDirectorySync(["live@partner.example"], []);
    assert.deepEqual(outcome.deactivated, []);
    assert.equal(s.built.identity.classify("live@partner.example").type, "internal");
    await s.built.identity.deactivate("live@partner.example");
    assert.equal(s.built.identity.classify("live@partner.example").type, "guest");
  } finally {
    await s.close();
  }
});

const inviteTeammate = (base: string, body: unknown, headers: Record<string, string> = { "x-admin-actor": ALICE }) =>
  fetch(`${base}/v1/admin/users/invite`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("teammates receive permanent access and appear before their first session", async () => {
  const { sent, mailer } = stubMailer();
  const s = start({ mailer, emailAuthDomain: "corp.example" });
  try {
    const r = await inviteTeammate(s.base, { email: " Engineer@Corp.example " });
    assert.equal(r.status, 200);
    const d: any = await r.json();
    assert.equal(d.member.expiresAt, null);
    assert.equal(d.member.kind, "teammate");
    assert.equal(d.emailSent, true);
    assert.ok(sent[0]);
    assert.match(sent[0].text, /no expiration/);
    assert.doesNotMatch(sent[0].html, /Invalid Date/);
    const list = await roster(s.base);
    assert.ok(list.users.some((u: any) => u.principalId === "engineer@corp.example" && u.sessionCount === 0));
    assert.equal(list.externalUsers[0].status, "active");
    assert.deepEqual(await coreEmailAdmission(s.base, undefined, "engineer@corp.example"), { allowed: true });
    assert.equal((await inviteTeammate(s.base, { email: "engineer@corp.example" })).status, 200);
    assert.equal(sent.length, 2);
    assert.equal((await roster(s.base)).externalUsers.length, 1);
    assert.equal((await revoke(s.base, "engineer@corp.example")).status, 200);
    assert.deepEqual(await coreEmailAdmission(s.base, undefined, "engineer@corp.example"), { allowed: false });
    assert.equal(s.built.identity.classify("engineer@corp.example").type, "guest");
  } finally {
    await s.close();
  }
});

test("teammate invitations validate expiry, require admin, and do not demote existing admins", async () => {
  const s = start();
  try {
    assert.equal((await inviteTeammate(s.base, { email: "a@corp.example" }, { "x-admin-actor": NOBODY })).status, 403);
    assert.equal((await inviteTeammate(s.base, { email: "invalid" })).status, 400);
    assert.equal(
      (await inviteTeammate(s.base, { email: "a@corp.example", expiresAt: Date.now() - DAY_MS })).status,
      400,
    );
    const first = await inviteTeammate(s.base, { email: "a@corp.example", role: "org_admin" });
    assert.equal(first.status, 200);
    const again = await inviteTeammate(s.base, { email: "a@corp.example", role: "member" });
    assert.equal(again.status, 200);
    const updated: any = await again.json();
    assert.equal(updated.member.role, "org_admin");
    assert.equal(updated.signInUrl, `${PORTAL}/auth/login`);
    assert.equal(adminStatusFromGrants(await s.built.admin.listGrants(tenant), "a@corp.example").isAdmin, true);
    assert.equal((await invite(s.base, { email: "a@corp.example", expiresAt: Date.now() + DAY_MS })).status, 400);
  } finally {
    await s.close();
  }
});

test("agent capabilities cannot create permanent teammate access", async () => {
  const s = start({ signed: true });
  try {
    const r = await inviteTeammate(
      s.base,
      { email: "a@corp.example" },
      { "x-agent-capability": await capFor("admin-alice") },
    );
    assert.equal(r.status, 403);
    assert.equal(s.built.identity.externalMember("a@corp.example"), undefined);
  } finally {
    await s.close();
  }
});

function invitationToken(text: string) {
  const url = text
    .replaceAll("\n", " ")
    .split(" ")
    .map((word) => URL.parse(word))
    .find((link) => link?.origin === PORTAL && link.pathname === "/auth/invite");
  assert.ok(url);
  return new URLSearchParams(url.hash.slice(1)).get("token")!;
}

test("mailbox invitation links are single use, scoped, and revocable", async () => {
  const { sent, mailer } = stubMailer();
  const s = start({ mailer });
  const redeem = (token: string) =>
    fetch(`${s.base}/v1/auth/invitations/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
  const issue = async () => {
    const r = await invite(s.base, { email: "qa@corp.example", expiresAt: Date.now() + DAY_MS, resendInvite: true });
    assert.equal(r.status, 200);
    const data: any = await r.json();
    assert.equal(data.emailSent, true);
    assert.equal(data.signInUrl, undefined);
    return invitationToken(sent.pop()!.text);
  };
  try {
    const token = await issue();
    const claims: any = await verifySignedPayload(token, SECRET);
    for (const purpose of ["invite", "email-invite"]) {
      assert.equal((await redeem(await mintSignedPayload({ ...claims, purpose }, SECRET))).status, 400);
    }
    assert.equal((await redeem(token + "tampered")).status, 400);
    assert.equal((await redeem(await mintSignedPayload({ ...claims, exp: Date.now() - 1 }, SECRET))).status, 400);
    assert.equal((await redeem(await mintSignedPayload({ ...claims, org: "org:other" }, SECRET))).status, 400);
    assert.equal(
      (await redeem(await mintSignedPayload({ ...claims, aud: "https://elsewhere.example" }, SECRET))).status,
      400,
    );
    const results = await Promise.all([redeem(token), redeem(token)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    const accepted: any = await results.find((r) => r.status === 200)!.json();
    assert.equal(accepted.email, "qa@corp.example");
    const revoked = await issue();
    assert.equal((await revoke(s.base, "qa@corp.example")).status, 200);
    assert.equal((await redeem(revoked)).status, 403);
    await issue();
    assert.equal((await redeem(revoked)).status, 403);
  } finally {
    await s.close();
  }
});

test("invitation redemption requires source authentication before consuming a valid invitation", async () => {
  const s = start({ signed: true });
  try {
    const now = Date.now();
    const inviteId = randomUUID();
    const email = "signed-teammate@corp.example";
    await s.built.identity.putExternalMember({
      email,
      role: "member",
      expiresAt: null,
      kind: "teammate",
      inviteId,
      invitedBy: "admin-alice",
      createdAt: now,
      updatedAt: now,
    });
    const gone = await revoke(s.base, email, { "x-agent-capability": await capFor("admin-alice") });
    assert.equal(gone.status, 403);
    assert.match(((await gone.json()) as any).message, /Teammates/);
    const baseClaims = {
      purpose: "accepted-email-invite",
      org: ORG,
      t: tenant.id,
      aud: PORTAL,
      email,
      inviteId,
      iat: now,
      exp: now + DAY_MS,
      jti: randomUUID(),
    };
    const body = JSON.stringify({ token: await mintSignedPayload(baseClaims, SECRET) });
    const post = (raw: string, sign = true) => {
      const p = withSourceAuthNonce("/v1/auth/invitations/redeem", SECRET);
      return fetch(`${s.base}${p}`, {
        method: "POST",
        headers: sign ? signedHeaders(SECRET, "POST", p, raw) : { "content-type": "application/json" },
        body: raw,
      });
    };
    assert.equal((await post(body)).status, 400);
    const receipts = s.built.invitationReceipts;
    await receipts.record(tenant, baseClaims.jti, baseClaims.exp);
    const expired = randomUUID();
    await receipts.record(tenant, expired, now - 1);
    assert.equal(await receipts.consume(tenant, expired), false);
    assert.equal(await withTenant(randomUUID(), (other) => receipts.consume(other, baseClaims.jti)), false);
    assert.equal((await post(body, false)).status, 401);
    const signed = await post(body);
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), { email, tenant: tenant.id });
    for (const bad of [
      { ...baseClaims, t: "bad" },
      { ...baseClaims, t: undefined },
    ])
      assert.equal((await post(JSON.stringify({ token: await mintSignedPayload(bad, SECRET) }))).status, 400);
    const reused = await post(body);
    assert.equal(reused.status, 400);
    assert.deepEqual(await reused.json(), { error: "invitation_used" });
  } finally {
    await s.close();
  }
});

test("teammate invites reject manual deactivation before changing access or sending mail", async () => {
  const { sent, mailer } = stubMailer();
  const s = start({ mailer });
  const email = "inactive@corp.example";
  try {
    await s.built.identity.deactivate(email);
    const denied = await inviteTeammate(s.base, { email, role: "org_admin" });
    assert.equal(denied.status, 409);
    assert.match(((await denied.json()) as any).message, /Reactivate/);
    assert.equal(s.built.identity.externalMember(email), undefined);
    assert.equal(adminStatusFromGrants(await s.built.admin.listGrants(tenant), email).isAdmin, false);
    assert.equal(sent.length, 0);
    assert.equal(s.built.identity.classify(email).type, "guest");

    await s.built.identity.reactivate(email);
    assert.equal((await inviteTeammate(s.base, { email })).status, 200);
    assert.equal((await revoke(s.base, email)).status, 200);
    assert.equal((await inviteTeammate(s.base, { email })).status, 200);
    assert.equal(s.built.identity.classify(email).type, "internal");
    assert.equal(sent.length, 2);
  } finally {
    await s.close();
  }
});
