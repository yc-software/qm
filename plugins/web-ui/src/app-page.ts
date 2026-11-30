import { reportHandledError } from "./browser-errors.ts";
import { activityItems, type RunActivityEntry } from "./items.ts";

const APP_PAGE_TOOL = "ui__app_page";
const SNAPSHOT_TIMEOUT_MS = 15_000;
const MAX_URL = 2_000;
const MAX_TITLE = 200;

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
      html: { type: "boolean", description: "Also return the HTML (cut at 60,000 characters)." },
      screenshot: {
        type: "boolean",
        description: "Also return a screenshot rendered from the page's DOM (not a pixel capture of the screen).",
      },
    },
  },
  timeoutMs: 20_000,
};

let drawer: Drawer | null = null;
const waiting = new Map<string, (snapshot: Snapshot) => void>();
const answered = new Set<string>();

function fromApp(origin: string, slug: string): boolean {
  try {
    return new URL(origin).hostname.startsWith(`${slug}.`);
  } catch {
    return false;
  }
}

function pageOf(data: { url?: unknown; title?: unknown }): AppPage | null {
  if (typeof data.url !== "string" || !data.url.startsWith("/")) return null;
  return {
    url: data.url.slice(0, MAX_URL),
    title: typeof data.title === "string" ? data.title.slice(0, MAX_TITLE) : "",
  };
}

export function watchAppPage(slug: string): void {
  if (window.parent === window) return;
  const current: Drawer = { slug, shell: false, page: null };
  drawer = current;
  window.addEventListener("message", (event) => {
    if (drawer !== current || event.source !== window.parent || !fromApp(event.origin, slug)) return;
    const data = event.data as { type?: unknown; id?: unknown; snapshot?: unknown; url?: unknown; title?: unknown };
    if (data?.type === "qm:app-page") {
      current.shell = true;
      current.page = pageOf(data) ?? current.page;
    }
    if (data?.type === "qm:app-snapshot" && typeof data.id === "string") {
      const snapshot = data.snapshot && typeof data.snapshot === "object" ? (data.snapshot as Snapshot) : {};
      waiting.get(data.id)?.(snapshot);
    }
  });
  window.parent.postMessage({ type: "qm:app-page-request" }, "*");
}

function ownThread(threadRef: string): Drawer | null {
  return drawer && threadRef.endsWith(`:app-edit:${drawer.slug}`) ? drawer : null;
}

export function appPageTurnFields(threadRef: string): Record<string, unknown> {
  const own = ownThread(threadRef);
  if (!own?.shell) return {};
  return { clientTools: [appPageTool], ...(own.page ? { appPage: own.page } : {}) };
}

function requestSnapshot(args: Record<string, unknown>): Promise<Snapshot> {
  const id = crypto.randomUUID();
  return new Promise<Snapshot>((resolve) => {
    const timer = setTimeout(() => done({ error: "the app tab did not answer" }), SNAPSHOT_TIMEOUT_MS);
    const done = (snapshot: Snapshot): void => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(snapshot);
    };
    waiting.set(id, done);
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
  const items = activityItems(activity);
  for (const item of items) {
    if (item.kind !== "ToolCall" || item.tool !== APP_PAGE_TOOL || answered.has(item.callId)) continue;
    answered.add(item.callId);
    if (items.some((other) => other.kind === "ToolResult" && other.callId === item.callId)) continue;
    const args =
      item.body.args && typeof item.body.args === "object" ? (item.body.args as Record<string, unknown>) : {};
    void requestSnapshot(args)
      .then((snapshot) =>
        post(`/api/runs/${encodeURIComponent(runId)}/signal`, {
          kind: "client_result",
          callId: item.callId,
          result: appPageResult(snapshot),
        }),
      )
      .catch((error: unknown) => reportHandledError("app_page_answer", error));
  }
}
