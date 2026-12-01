import { appState } from "./shell-state.ts";
import { appEditSlug } from "../../chassis/src/app-edit.ts";
import { SURFACE_BRIEFING_STATE_MAX } from "../../chassis/src/client-surface.ts";

interface Drawer {
  slug: string;
  page: { url: string; title: string } | null;
}

let drawer: Drawer | null = null;

export function fromAppOrigin(origin: string, slug: string): boolean {
  try {
    return new URL(origin).hostname.startsWith(`${slug}.`);
  } catch {
    return false;
  }
}

export function watchAppPage(slug: string): void {
  if (window.parent === window) return;
  const current: Drawer = { slug, page: null };
  drawer = current;
  window.addEventListener("message", (event) => {
    if (drawer !== current || event.source !== window.parent || !fromAppOrigin(event.origin, slug)) return;
    const data = event.data as { type?: unknown; url?: unknown; title?: unknown };
    if (data?.type !== "qm:app-page" || typeof data.url !== "string") return;
    current.page = { url: data.url, title: typeof data.title === "string" ? data.title : "" };
  });
  window.parent.postMessage({ type: "qm:app-page-request" }, "*");
}

export function appPageTurnFields(threadRef: string): Record<string, unknown> {
  const page = drawer?.page;
  if (!page || appEditSlug(threadRef, appState.me?.user) !== drawer?.slug) return {};
  return {
    surfaceBriefing: {
      name: "App drawer",
      instructions: "The person has this app open beside the chat; this is the page it is showing.",
      state: `Page: ${page.url}${page.title ? `\nTitle: ${page.title}` : ""}`.slice(0, SURFACE_BRIEFING_STATE_MAX),
    },
  };
}
