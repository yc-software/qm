import type { IncomingMessage, ServerResponse } from "node:http";
import { signedHeaders, withSourceAuthNonce } from "../../chassis/src/core-client.ts";
import { errChain } from "../../chassis/src/errors.ts";
import { sendBuffered } from "../../chassis/src/http.ts";
import { compilePath } from "../../chassis/src/router.ts";
import {
  connectErrorHtml,
  connectImpersonatingHtml,
  connectOtherWorkspaceHtml,
  connectWrongAccountHtml,
} from "./pages.ts";
import type { SessionClaims } from "./session.ts";
import type { WorkspaceLink } from "./tenant-choice.ts";

const CALLBACK = compilePath("/v1/connectors/oauth/:provider/callback");

interface ConnectorCallbackDeps {
  core: string;
  signingSecret: string | undefined;
  impersonating: (req: IncomingMessage, session: SessionClaims) => boolean;
  identity: (
    req: IncomingMessage,
    session: SessionClaims,
    link: WorkspaceLink | null,
  ) => Promise<Record<string, string> | null>;
  page: (res: ServerResponse, status: number, html: string) => void;
}

export function createConnectorCallback(deps: ConnectorCallbackDeps) {
  async function respond(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    provider: string,
    session: SessionClaims,
  ): Promise<void> {
    const path = withSourceAuthNonce(`${url.pathname}${url.search}`, deps.signingSecret);
    let r: Response;
    try {
      const state = (url.searchParams.get("state") ?? "").trim();
      const identity = await deps.identity(req, session, state ? { kind: "oauth_flow", id: state } : null);
      if (!identity) return deps.page(res, 403, connectOtherWorkspaceHtml());
      r = await fetch(`${deps.core}${path}`, {
        headers: { ...signedHeaders(deps.signingSecret, "GET", path), ...identity },
        redirect: "manual",
      });
    } catch (error) {
      console.warn(`[portal] connector callback failed: ${errChain(error)}`);
      return deps.page(
        res,
        502,
        connectErrorHtml("We couldn't reach the connection service. Please try connecting again in a moment."),
      );
    }
    const location = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && location) {
      res.writeHead(r.status, { location, "cache-control": "no-store" });
      return void res.end();
    }
    const body = await r.text();
    if (r.status < 400)
      return sendBuffered(
        res,
        r.status,
        {
          "content-type": r.headers.get("content-type") ?? "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
        body,
      );
    let data: { error?: string; label?: string } = {};
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object") data = parsed as typeof data;
    } catch {
      data = {};
    }
    if (r.status === 403 && data.error === "wrong_recipient")
      return deps.page(res, 403, connectWrongAccountHtml({ provider, label: data.label }));
    console.warn(`[portal] connector callback rejected (HTTP ${r.status}): ${body}`);
    return deps.page(
      res,
      r.status,
      connectErrorHtml(
        data.error === "oauth_denied"
          ? "Authorization was cancelled. Start connecting again when you're ready."
          : "We couldn't complete this connection. Please start connecting again.",
      ),
    );
  }

  return async function connectorCallback(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    session: SessionClaims | null,
    signIn: () => void,
  ): Promise<boolean> {
    const params: Record<string, string> = {};
    if (req.method !== "GET" || !CALLBACK.test("GET", url.pathname, params)) return false;
    if (!session) signIn();
    else if (deps.impersonating(req, session)) deps.page(res, 403, connectImpersonatingHtml());
    else await respond(req, res, url, params.provider ?? "", session);
    return true;
  };
}
