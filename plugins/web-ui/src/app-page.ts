import { appState } from "./shell-state.ts";
import { appEditSlug } from "../../chassis/src/app-edit.ts";
import { SURFACE_BRIEFING_STATE_MAX } from "../../chassis/src/client-surface.ts";

interface AppPage {
  url: string;
  title: string;
}

interface Drawer {
  slug: string;
  page: AppPage | null;
  showing: () => boolean;
}

let drawer: Drawer | null = null;

export function fromAppOrigin(origin: string, slug: string): boolean {
  try {
    return new URL(origin).hostname.startsWith(`${slug}.`);
  } catch {
    return false;
  }
}

function reportedPage(event: MessageEvent, from: Window | null, slug: string): AppPage | null {
  if (!from || event.source !== from || !fromAppOrigin(event.origin, slug)) return null;
  const data = event.data as { type?: unknown; url?: unknown; title?: unknown } | null;
  if (data?.type !== "qm:app-page" || typeof data.url !== "string") return null;
  return { url: data.url, title: typeof data.title === "string" ? data.title : "" };
}

export function watchAppPage(slug: string): void {
  if (window.parent === window) return;
  const current: Drawer = { slug, page: null, showing: () => true };
  drawer = current;
  window.addEventListener("message", (event) => {
    if (drawer === current) current.page = reportedPage(event, window.parent, slug) ?? current.page;
  });
  window.parent.postMessage({ type: "qm:app-page-request" }, "*");
}

export function noteFramedAppPage(event: MessageEvent, frame: HTMLIFrameElement, slug: string): void {
  const page = reportedPage(event, frame.contentWindow, slug);
  if (page) drawer = { slug, page, showing: () => frame.isConnected };
}

export function appPageTurnFields(threadRef: string): Record<string, unknown> {
  const page = drawer?.showing() ? drawer.page : null;
  if (!page || appEditSlug(threadRef, appState.me?.user) !== drawer?.slug) return {};
  return {
    surfaceBriefing: {
      name: "App drawer",
      instructions: "The person has this app open beside the chat; this is the page it is showing.",
      state: `Page: ${page.url}${page.title ? `\nTitle: ${page.title}` : ""}`.slice(0, SURFACE_BRIEFING_STATE_MAX),
    },
  };
}
