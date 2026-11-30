import { domScreenshot } from "./dom-screenshot.ts";

declare global {
  interface Window {
    __qmAppScreenshot?: (target: Element) => Promise<{ dataUrl?: string; error?: string }>;
  }
}

window.__qmAppScreenshot = async (target) =>
  target instanceof HTMLElement
    ? domScreenshot(target, { backgroundColor: "#ffffff", wholePage: true })
    : { error: "that element cannot be rendered" };
