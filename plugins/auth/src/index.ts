import { reportBackendError } from "../../chassis/src/error-reporting.ts";
import "./instrument.ts";
import { coreRememberedSessions } from "./sessions.ts";
import { createServer } from "node:http";
import { destroyIfRequestFailed, json, logUnansweredCloses } from "../../chassis/src/http.ts";
import { bootProblems, readConfig } from "./config.ts";
import { coreClaimStore } from "../../chassis/src/claims.ts";
import { coreEmailAdmission } from "../../chassis/src/external-members.ts";
import { signedHeaders, withSourceAuthNonce } from "../../chassis/src/core-client.ts";
import { createBrandingCache } from "../../chassis/src/branding.ts";
import { mailerFor } from "./email.ts";
import { loadSigningKey } from "./keys.ts";
import { TokenSigner } from "./tokens.ts";
import { createAuthHandler } from "./server.ts";

const IS_PROD = process.env.NODE_ENV === "production";
const CFG = readConfig(process.env);

export function bootChecks(): void {
  const problems = bootProblems(CFG, IS_PROD);
  if (!problems.length) return;
  for (const problem of problems) console.error(`[auth] FATAL: ${problem}`);
  throw new Error(`auth broker refusing to start: ${problems.length} misconfiguration(s)`);
}

export async function startServer(options: {
  port: number;
  host: string;
  trustedSignInLabel?: string;
}): Promise<import("node:http").Server> {
  bootChecks();
  const signingKey = await loadSigningKey(CFG.signingJwk!);
  const mailer = mailerFor(CFG);
  const branding = createBrandingCache(async () => {
    const path = withSourceAuthNonce("/v1/surface-config", CFG.coreSigningSecret);
    const r = await fetch(`${CFG.coreApiUrl}${path}`, {
      headers: signedHeaders(CFG.coreSigningSecret, "GET", path),
      signal: AbortSignal.timeout(2_000),
    });
    if (!r.ok) throw new Error(`surface-config ${r.status}`);
    const b = ((await r.json()) as { branding?: { selfLabel?: unknown } }).branding;
    return typeof b?.selfLabel === "string" ? { selfLabel: b.selfLabel } : {};
  });
  const handle = createAuthHandler({
    cfg: CFG,
    trustedSignInLabel: options.trustedSignInLabel,
    signingKey,
    signer: new TokenSigner(CFG.tokenSecret, CFG.issuer),
    sessions: coreRememberedSessions(CFG.coreApiUrl, CFG.coreSigningSecret),
    claims: coreClaimStore(CFG.coreApiUrl, CFG.coreSigningSecret, "auth"),
    mailer,
    emailAllowed: async (email) =>
      (await coreEmailAdmission(CFG.coreApiUrl, CFG.coreSigningSecret, email, "auth")).allowed,
    brandName: () => {
      void branding.forRender();
      return branding.current().selfLabel || CFG.brandName;
    },
  });
  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      if (destroyIfRequestFailed(req, res, err)) return;
      reportBackendError(err);
      console.error("[auth] 500 %s %s: %s", req.method ?? "?", (req.url ?? "?").split("?")[0], String(err));
      if (!res.headersSent) json(res, 500, { error: "internal_error" });
      else res.end();
    });
  });
  logUnansweredCloses(server, "auth");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  console.log(
    `[auth] sign-in broker on http://${options.host}:${options.port} (issuer ${CFG.issuer}, key ${signingKey.kid}, ${mailer ? `${CFG.transport} email` : "email not configured"})`,
  );
  if (!CFG.coreSigningSecret)
    console.warn(
      "[auth] CORE_SIGNING_SECRET unset, so core will reject the single-use claims that make links and codes one-shot",
    );
  return server;
}
