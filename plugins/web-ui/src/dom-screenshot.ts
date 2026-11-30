import { errMessage } from "../../chassis/src/errors.ts";

const SCREENSHOT_BUDGET_CHARS = 600_000;

function cropTo(source: HTMLCanvasElement, target: Element): HTMLCanvasElement {
  const view = target.ownerDocument.defaultView;
  const rect = target.getBoundingClientRect();
  const out = target.ownerDocument.createElement("canvas");
  out.width = Math.max(1, Math.round(rect.width));
  out.height = Math.max(1, Math.round(rect.height));
  out
    .getContext("2d")
    ?.drawImage(
      source,
      rect.left + (view?.scrollX ?? 0),
      rect.top + (view?.scrollY ?? 0),
      out.width,
      out.height,
      0,
      0,
      out.width,
      out.height,
    );
  return out;
}

export async function domScreenshot(
  target: HTMLElement,
  opts: { backgroundColor?: string; wholePage?: boolean } = {},
): Promise<{ dataUrl?: string; error?: string }> {
  try {
    const { toCanvas } = await import("html-to-image");
    const page = target.ownerDocument.documentElement;
    const canvas = opts.wholePage
      ? cropTo(
          await toCanvas(page, {
            pixelRatio: 1,
            width: page.scrollWidth,
            height: page.scrollHeight,
            ...(opts.backgroundColor ? { backgroundColor: opts.backgroundColor } : {}),
          }),
          target,
        )
      : await toCanvas(target, {
          pixelRatio: 1,
          ...(opts.backgroundColor ? { backgroundColor: opts.backgroundColor } : {}),
        });
    for (const quality of [0.7, 0.4]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl.length <= SCREENSHOT_BUDGET_CHARS) return { dataUrl };
    }
    return { error: "screenshot exceeded the size budget; narrow it with a selector" };
  } catch (error) {
    return { error: errMessage(error) };
  }
}
