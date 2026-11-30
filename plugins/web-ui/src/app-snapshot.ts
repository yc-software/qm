import { errMessage } from "../../chassis/src/errors.ts";
import { documentSnapshot } from "./dom-snapshot.ts";

interface AppSnapshotRequest {
  selector?: unknown;
  html?: unknown;
  screenshot?: unknown;
}

declare global {
  interface Window {
    __qmAppSnapshot?: (request: AppSnapshotRequest) => Promise<Record<string, unknown>>;
  }
}

window.__qmAppSnapshot = (request) =>
  documentSnapshot(
    {
      ...(typeof request.selector === "string" && request.selector.trim() ? { selector: request.selector.trim() } : {}),
      html: request.html === true,
      text: true,
      screenshot: request.screenshot === true,
    },
    { scroll: { x: Math.round(scrollX), y: Math.round(scrollY) } },
    { backgroundColor: "#ffffff", wholePage: true },
  ).catch((error: unknown) => ({ error: errMessage(error) }));
