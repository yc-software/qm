import type { ServerResponse } from "node:http";
import { errMessage } from "../../chassis/src/errors.ts";
import { mintDesktopInstall, openDesktopInstall } from "./desktop-login.ts";
import { trustedSubject, type SessionClaims } from "./session.ts";

export type CompanyTenantLookup = (company: string, principal: string, email: string | null) => Promise<string | null>;

export interface CompanyInstallDeps {
  publicUrl: string;
  origin: string;
  org: string;
  sessionMaxTtlS: number;
  companyTenant: CompanyTenantLookup | undefined;
  trustedIssuer: string | undefined;
  sendHtml: (res: ServerResponse, status: number, html: string) => void;
  signInErrorHtml: (detail: string) => string;
  noCompanyHtml: (signedIn: boolean) => string;
}

export const DESKTOP_DOWNLOAD_PATH = "/api/desktop/download";

const COMPANY_TARGETS = new Set([DESKTOP_DOWNLOAD_PATH, "/auth/desktop"]);
const REFRESHED = "company_signin";

export function createCompanyInstall(deps: CompanyInstallDeps) {
  function requestedCompany(target: string | URL): string | undefined {
    const url = typeof target === "string" ? new URL(target, deps.publicUrl) : target;
    return (
      (url.origin === deps.origin && COMPANY_TARGETS.has(url.pathname) && url.searchParams.get("company")) || undefined
    );
  }

  function isCompanyRetry(target: string): boolean {
    const url = new URL(target, deps.publicUrl);
    return url.searchParams.has(REFRESHED) && requestedCompany(url) !== undefined;
  }

  async function companySession(
    res: ServerResponse,
    session: SessionClaims,
    target: URL,
  ): Promise<SessionClaims | undefined> {
    const company = requestedCompany(`${target.pathname}${target.search}`);
    if (company === undefined) return session;
    const sub = trustedSubject(session, deps.trustedIssuer);
    try {
      if (sub && deps.companyTenant) {
        const tenant = await deps.companyTenant(company, sub, session.trustedEmail ?? null);
        if (tenant) return { ...session, sub, t: tenant };
      }
    } catch (e) {
      console.error(`[portal] company workspace lookup failed: ${errMessage(e, "unknown")}`);
      deps.sendHtml(res, 503, deps.signInErrorHtml("Sign-in is temporarily unavailable. Please try again."));
      return undefined;
    }
    if (!deps.companyTenant || target.searchParams.has(REFRESHED)) {
      deps.sendHtml(res, 403, deps.noCompanyHtml(true));
      return undefined;
    }
    const retry = new URL(`${target.pathname}${target.search}`, deps.publicUrl);
    retry.searchParams.set(REFRESHED, "1");
    res.writeHead(303, {
      location: `/auth/trusted/login?returnTo=${encodeURIComponent(`${retry.pathname}${retry.search}`)}`,
      "cache-control": "no-store",
    });
    res.end();
    return undefined;
  }

  async function download(res: ServerResponse, session: SessionClaims, url: URL, secret: string): Promise<boolean> {
    const installer = await companySession(res, session, url);
    if (!installer) return true;
    const given = url.searchParams.get("install");
    const own = given ? await openDesktopInstall(given, secret, deps.origin, deps.org, deps.sessionMaxTtlS) : null;
    if (
      own &&
      own.session.sub === installer.sub &&
      own.session.t === installer.t &&
      own.session.trustedSub === installer.trustedSub &&
      own.session.trustedEmail === installer.trustedEmail
    )
      return false;
    const install = new URL(DESKTOP_DOWNLOAD_PATH, deps.origin);
    install.searchParams.set("install", await mintDesktopInstall(installer, secret, deps.origin));
    const company = requestedCompany(`${url.pathname}${url.search}`);
    if (company !== undefined) install.searchParams.set("company", company);
    res.writeHead(303, { location: `${install.pathname}${install.search}`, "cache-control": "no-store" });
    res.end();
    return true;
  }

  return { requestedCompany, isCompanyRetry, companySession, download };
}
