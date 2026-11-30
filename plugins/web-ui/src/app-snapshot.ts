import { toJpeg } from "html-to-image";

const MAX_DATA_URL_CHARS = 3_000_000;
const MAX_HEIGHT_PX = 4_000;

declare global {
  interface Window {
    __qmAppScreenshot?: (target: Element) => Promise<{ dataUrl?: string; error?: string }>;
  }
}

window.__qmAppScreenshot = async (target) => {
  if (!(target instanceof HTMLElement)) return { error: "that element cannot be rendered" };
  const natural = target === document.documentElement ? target.scrollHeight : target.getBoundingClientRect().height;
  const clamp = natural > MAX_HEIGHT_PX ? { height: MAX_HEIGHT_PX } : {};
  try {
    for (const quality of [0.7, 0.4]) {
      const dataUrl = await toJpeg(target, { quality, pixelRatio: 1, backgroundColor: "#ffffff", ...clamp });
      if (dataUrl.length <= MAX_DATA_URL_CHARS) return { dataUrl };
    }
    return { error: "the screenshot exceeded the size budget; narrow it with a selector" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};
