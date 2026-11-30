import { reportHandledError } from "./browser-errors.ts";
import { errMessage } from "../../chassis/src/errors.ts";
import { activityItems, type RunActivityEntry } from "./items.ts";
import { appState } from "./shell-state.ts";
import { appEditSlug } from "../../chassis/src/app-edit.ts";

const APP_PAGE_TOOL = "ui__app_page";
const SURFACE_STATE_MAX = 20_000;

interface AppPage {
  url: string;
  title: string;
}

interface Drawer {
  slug: string;
  shell: boolean;
  page: AppPage | null;
}

type Snapshot = Record<string, unknown>;
type ClientResult = { content: string; isError?: boolean; images?: Array<{ data: string; mimeType: "image/jpeg" }> };

const appPageTool = {
  name: APP_PAGE_TOOL,
  description:
    "Look at the app page the person has open beside this chat, as their browser shows it now: its URL, title and visible text, and optionally its HTML and a screenshot.",
  inputSchema: {
    type: "object",
    properties: {
      selector: { type: "string", description: "CSS selector of one element to capture instead of the whole page." },
      html: { type: "boolean", description: "Also return the HTML." },
      screenshot: {
        type: "boolean",
        description: "Also return a screenshot rendered from the page's DOM (not a pixel capture of the screen).",
      },
    },
  },
};

let drawer: Drawer | null = null;
const waiting = new Map<string, (snapshot: Snapshot) => void>();
const answered = new Set<string>();

export function fromAppOrigin(origin: string, slug: string): boolean {
  try {
    return new URL(origin).hostname.startsWith(`${slug}.`);
  } catch {
    return false;
  }
}

export function watchAppPage(slug: string): void {
  if (window.parent === window) return;
  const current: Drawer = { slug, shell: false, page: null };
  drawer = current;
  window.addEventListener("message", (event) => {
    if (drawer !== current || event.source !== window.parent || !fromAppOrigin(event.origin, slug)) return;
    const data = event.data as { type?: unknown; id?: unknown; snapshot?: unknown; url?: unknown; title?: unknown };
    if (data?.type === "qm:app-page" && typeof data.url === "string") {
      current.shell = true;
      current.page = { url: data.url, title: typeof data.title === "string" ? data.title : "" };
    }
    if (data?.type === "qm:app-snapshot" && typeof data.id === "string") {
      const snapshot = data.snapshot && typeof data.snapshot === "object" ? (data.snapshot as Snapshot) : {};
      waiting.get(data.id)?.(snapshot);
      waiting.delete(data.id);
    }
  });
  window.parent.postMessage({ type: "qm:app-page-request" }, "*");
}

export function appPageTurnFields(threadRef: string): Record<string, unknown> {
  if (!drawer?.shell || appEditSlug(threadRef, appState.me?.user) !== drawer.slug) return {};
  const page = drawer.page;
  return {
    clientTools: [appPageTool],
    surfaceBriefing: {
      name: "App drawer",
      instructions: `The person has this app open beside the chat. To see what is on its page (text, HTML or a screenshot), call ${APP_PAGE_TOOL}; do not ask them to paste the URL or describe the screen.`,
      ...(page
        ? { state: `Page: ${page.url}${page.title ? `\nTitle: ${page.title}` : ""}`.slice(0, SURFACE_STATE_MAX) }
        : {}),
    },
  };
}

function requestSnapshot(args: Record<string, unknown>): Promise<Snapshot> {
  const id = crypto.randomUUID();
  return new Promise<Snapshot>((resolve) => {
    waiting.set(id, resolve);
    window.parent.postMessage(
      {
        type: "qm:app-snapshot-request",
        id,
        selector: typeof args.selector === "string" ? args.selector : undefined,
        html: args.html === true,
        screenshot: args.screenshot === true,
      },
      "*",
    );
  });
}

export function appPageResult(snapshot: Snapshot): ClientResult {
  const { screenshot, text, html, ...rest } = snapshot;
  const shot =
    screenshot && typeof screenshot === "object" ? (screenshot as { dataUrl?: unknown; error?: unknown }) : null;
  const jpeg =
    typeof shot?.dataUrl === "string" && shot.dataUrl.startsWith("data:image/jpeg;base64,")
      ? shot.dataUrl.slice("data:image/jpeg;base64,".length)
      : null;
  const lines = [
    JSON.stringify({
      ...rest,
      ...(shot ? { screenshot: jpeg ? "attached" : String(shot.error ?? "unavailable") } : {}),
    }),
    ...(typeof text === "string" ? ["Visible text:", text] : []),
    ...(typeof html === "string" ? ["HTML:", html] : []),
  ];
  return {
    content: lines.join("\n\n"),
    ...(typeof snapshot.error === "string" ? { isError: true } : {}),
    ...(jpeg ? { images: [{ data: jpeg, mimeType: "image/jpeg" as const }] } : {}),
  };
}

export function answerAppPageCalls(
  activity: readonly RunActivityEntry[],
  runId: string | null,
  post: (path: string, body: unknown) => Promise<unknown>,
): void {
  if (!drawer?.shell || !runId) return;
  const path = `/api/runs/${encodeURIComponent(runId)}/signal`;
  const items = activityItems(activity);
  for (const item of items) {
    if (item.kind !== "ToolCall" || item.tool !== APP_PAGE_TOOL || answered.has(item.callId)) continue;
    answered.add(item.callId);
    if (items.some((other) => other.kind === "ToolResult" && other.callId === item.callId)) continue;
    const args =
      item.body.args && typeof item.body.args === "object" ? (item.body.args as Record<string, unknown>) : {};
    const answer = (result: ClientResult) => post(path, { kind: "client_result", callId: item.callId, result });
    void requestSnapshot(args)
      .then((snapshot) =>
        answer(appPageResult(snapshot)).catch((error: unknown) => {
          reportHandledError("app_page_deliver", error);
          return answer({ content: `the page snapshot could not be delivered: ${errMessage(error)}`, isError: true });
        }),
      )
      .catch((error: unknown) => reportHandledError("app_page_deliver", error));
  }
}
