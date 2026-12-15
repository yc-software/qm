import type { IncomingMessage, ServerResponse } from "node:http";
import { signedHeaders, withSourceAuthNonce } from "../../chassis/src/core-client.ts";
import { errChain } from "../../chassis/src/errors.ts";
import { compilePath } from "../../chassis/src/router.ts";
import { connectErrorHtml, connectImpersonatingHtml, connectPage, LOCK_ICON, OTHER_WORKSPACE } from "./pages.ts";
import type { SessionClaims } from "./session.ts";

const PAGE = compilePath("/connect/slack-account/:ticket");
const RENEW = compilePath("/connect/slack-account/:ticket/renew");
const LINK_ICON = `<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>`;

interface SlackAccountDeps {
  core: string;
  signingSecret: string | undefined;
  impersonating: (req: IncomingMessage, session: SessionClaims) => boolean;
  identity: (session: SessionClaims) => Record<string, string>;
  sameOrigin: (req: IncomingMessage) => boolean;
  page: (res: ServerResponse, status: number, html: string) => void;
}

interface LinkAnswer {
  state?: string;
  error?: string;
  message?: string;
  slack?: string;
}

function postButton(action: string, label: string): string {
  return `<form method="post" action="${action}"><button class="btn primary" type="submit">${label}</button></form>`;
}

function answerPage(path: string, answer: LinkAnswer, signedInAs: string | undefined): string {
  const slack = answer.slack ?? "this Slack account";
  if (answer.state === "ready")
    return connectPage({
      title: "Connect your Slack account",
      body: `Connect the Slack account ${slack} to the account you're signed in with${signedInAs ? `, ${signedInAs}` : ""}? Only continue if this Slack account is yours.`,
      action: postButton(path, "Connect account"),
      icon: LINK_ICON,
    });
  if (answer.state === "connected")
    return connectPage({
      title: "Accounts connected",
      body: `The Slack account ${slack} and this account are now one. Head back to Slack and carry on.`,
      action: `<a class="btn ghost" href="/">Continue on the web</a>`,
      icon: LINK_ICON,
    });
  if (answer.state === "asked")
    return connectPage({
      title: "Finish in Slack",
      body: `Open your Slack direct messages and choose Connect on the request that just arrived. Nothing changes until you do.`,
      icon: LINK_ICON,
    });
  if (answer.state === "sent")
    return connectPage({
      title: "Check Slack",
      body: "A new link is on its way to your Slack direct messages.",
      icon: LINK_ICON,
    });
  if (answer.error === "expired")
    return connectPage({
      title: answer.message ?? "This link has expired",
      body: "Send a new one to your Slack direct messages.",
      action: postButton(`${path}/renew`, "Send a new link"),
      icon: LOCK_ICON,
    });
  if (answer.error === "other_workspace") return connectPage({ ...OTHER_WORKSPACE, icon: LOCK_ICON });
  return connectPage({
    title: "Can't connect this Slack account",
    body: answer.message ?? "Try the link again in a moment.",
  });
}

export function createSlackAccountConnect(deps: SlackAccountDeps) {
  async function respond(
    res: ServerResponse,
    session: SessionClaims,
    method: "GET" | "POST",
    ticket: string,
    renew: boolean,
  ): Promise<void> {
    const segment = encodeURIComponent(ticket);
    const corePath = withSourceAuthNonce(
      `/v1/slack/account-link/${segment}${renew ? "/renew" : ""}`,
      deps.signingSecret,
    );
    const body = method === "POST" ? "{}" : "";
    let status: number;
    let answer: LinkAnswer;
    try {
      const r = await fetch(`${deps.core}${corePath}`, {
        method,
        headers: { ...signedHeaders(deps.signingSecret, method, corePath, body), ...deps.identity(session) },
        ...(body ? { body } : {}),
      });
      status = r.status;
      answer = (await r.json()) as LinkAnswer;
    } catch (error) {
      console.warn(`[portal] slack account connect failed: ${errChain(error)}`);
      return deps.page(res, 502, connectErrorHtml("We couldn't reach the service. Try the link again in a moment."));
    }
    deps.page(res, status, answerPage(`/connect/slack-account/${segment}`, answer, session.name));
  }

  return async function slackAccountConnect(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    session: SessionClaims | null,
    signIn: () => void,
  ): Promise<boolean> {
    const method = req.method;
    const params: Record<string, string> = {};
    const renew = method === "POST" && RENEW.test(method, url.pathname, params);
    if (!renew && !((method === "GET" || method === "POST") && PAGE.test(method, url.pathname, params))) return false;
    const ticket = params.ticket ?? "";
    if (!session && method === "POST") {
      res.writeHead(303, {
        location: `/connect/slack-account/${encodeURIComponent(ticket)}`,
        "cache-control": "no-store",
      });
      res.end();
    } else if (!session) signIn();
    else if (deps.impersonating(req, session)) deps.page(res, 403, connectImpersonatingHtml());
    else if (method === "POST" && !deps.sameOrigin(req))
      deps.page(res, 403, connectErrorHtml("That request came from another site. Open the link from Slack again."));
    else await respond(res, session, method, ticket, renew);
    return true;
  };
}
