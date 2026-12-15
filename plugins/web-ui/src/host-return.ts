import { appState } from "./shell-state";
import { reportHandledError } from "./browser-errors";

type Flow = "slack-install" | "slack-account" | "apps";

const KEY = "qm-host-return";

function flowOf(params: URLSearchParams): Flow {
  if (params.has("slack")) return "slack-install";
  return params.get("connect") === "slack" ? "slack-account" : "apps";
}

export function captureHostReturn(href: string): void {
  const url = new URL(href);
  const target = url.searchParams.get("hostReturn");
  if (!target) return;
  url.searchParams.delete("hostReturn");
  history.replaceState(history.state, "", url);
  sessionStorage.setItem(KEY, JSON.stringify({ target, path: url.pathname, flow: flowOf(url.searchParams) }));
}

function hostTarget(flow: Flow): string | null {
  try {
    const pending = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as {
      target: string;
      path: string;
      flow: Flow;
    } | null;
    if (pending?.flow !== flow || pending.path !== location.pathname) return null;
    const target = new URL(pending.target);
    const hosts = (appState.me?.chatSurfaces ?? []).flatMap(({ url }) => (url ? [new URL(url).origin] : []));
    return ["http:", "https:"].includes(target.protocol) && hosts.includes(target.origin) ? target.href : null;
  } catch (error) {
    reportHandledError("web:host_return", error);
    return null;
  }
}

export function returnToHost(flow: Flow): boolean {
  const target = hostTarget(flow);
  if (!target) return false;
  sessionStorage.removeItem(KEY);
  location.assign(target);
  return true;
}
