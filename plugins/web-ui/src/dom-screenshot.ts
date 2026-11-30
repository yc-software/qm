import { errMessage } from "../../chassis/src/errors.ts";

const SCREENSHOT_BUDGET_CHARS = 600_000;

export async function domScreenshot(
  target: HTMLElement,
  backgroundColor?: string,
): Promise<{ dataUrl?: string; error?: string }> {
  try {
    const { toJpeg } = await import("html-to-image");
    for (const quality of [0.7, 0.4]) {
      const dataUrl = await toJpeg(target, { quality, pixelRatio: 1, ...(backgroundColor ? { backgroundColor } : {}) });
      if (dataUrl.length <= SCREENSHOT_BUDGET_CHARS) return { dataUrl };
    }
    return { error: "screenshot exceeded the size budget; narrow it with a selector" };
  } catch (error) {
    return { error: errMessage(error) };
  }
}
