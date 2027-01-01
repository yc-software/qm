import { appSessionKey, deriveKey, openSession, sessionLifetime } from "../../plugins/portal/src/session.ts";
import { orgId } from "../config.ts";

export const FRAME_SESSION_COOKIE = "portal_session_x";

export interface PortalViewerSession {
  sub: string;
  kind: "portal" | "app-member" | "guest";
  t?: string;
}

export function portalSession(
  cookieHeader: string | undefined,
  secret: string,
  now = Date.now(),
  maxAgeSeconds = sessionLifetime().max,
  match?: (session: PortalViewerSession) => boolean,
  host?: string,
): PortalViewerSession | null {
  return portalSessionFrom(cookieHeader, "portal_session", secret, now, maxAgeSeconds, match, host);
}

export function portalSessionFrom(
  cookieHeader: string | undefined,
  name: string,
  secret: string,
  now = Date.now(),
  maxAgeSeconds = sessionLifetime().max,
  match?: (session: PortalViewerSession) => boolean,
  host?: string,
): PortalViewerSession | null {
  const key = deriveKey(secret, "portal.session.v1");
  const hostKey = host ? appSessionKey(secret, host) : undefined;
  const expectedOrg = orgId();
  let fallback: PortalViewerSession | null = null;
  for (const token of readCookies(cookieHeader, name)) {
    const member = hostKey && openSession(token, hostKey, now, expectedOrg, maxAgeSeconds);
    const session = member ?? openSession(token, key, now, expectedOrg, maxAgeSeconds);
    if (!session || (member && (!member.appOnly || !member.t))) continue;
    const portalKind = session.appOnly ? "guest" : "portal";
    const viewer: PortalViewerSession = {
      sub: session.sub,
      kind: member ? "app-member" : portalKind,
      ...(session.t !== undefined ? { t: session.t } : {}),
    };
    if (!match || match(viewer)) return viewer;
    fallback ??= viewer;
  }
  return fallback;
}

function readCookies(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  for (const part of (header ?? "").split(";")) {
    const p = part.trim();
    if (!p.startsWith(`${name}=`)) continue;
    try {
      out.push(decodeURIComponent(p.slice(name.length + 1)));
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }
  return out;
}
