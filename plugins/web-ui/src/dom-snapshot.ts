import { errMessage } from "../../chassis/src/errors.ts";

const SCREENSHOT_BUDGET_CHARS = 600_000;
const SNAPSHOT_BUDGET_BYTES = 700_000;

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

function stylesheetText(): string {
  const out: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      out.push(Array.from(sheet.cssRules, (rule) => rule.cssText).join("\n"));
    } catch {
      out.push(`/* unreadable stylesheet: ${sheet.href ?? "inline"} */`);
    }
  }
  return out.join("\n");
}

function serializeWithShadow(el: Element): string {
  const withShadow = el as Element & { getHTML?: (o: { serializableShadowRoots: boolean }) => string };
  if (!withShadow.getHTML) return el.outerHTML;
  const tag = el.tagName.toLowerCase();
  const attrs = Array.from(
    el.attributes,
    (a) => ` ${a.name}="${a.value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`,
  ).join("");
  return `<${tag}${attrs}>${withShadow.getHTML({ serializableShadowRoots: true })}</${tag}>`;
}

const byteLength = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

export function fitSnapshot(
  snapshot: Record<string, unknown>,
  budget = SNAPSHOT_BUDGET_BYTES,
): Record<string, unknown> {
  const out = { ...snapshot };
  const truncated: string[] = [];
  for (const field of ["html", "text", "css", "sessions", "screenshot"]) {
    const over = byteLength({ ...out, truncated: [...truncated, field] }) - budget;
    if (over <= 0) break;
    const value = out[field];
    if (value === undefined) continue;
    truncated.push(field);
    if (typeof value === "string" && field !== "screenshot") {
      out[field] = value.slice(0, Math.max(0, value.length - over));
      while (byteLength({ ...out, truncated }) > budget && (out[field] as string).length)
        out[field] = (out[field] as string).slice(0, Math.floor((out[field] as string).length * 0.9));
    } else delete out[field];
  }
  return truncated.length ? { ...out, truncated } : out;
}

export interface SnapshotRequest {
  selector?: string;
  html: boolean;
  text?: boolean;
  css?: boolean;
  screenshot?: boolean;
}

export async function documentSnapshot(
  request: SnapshotRequest,
  extra: Record<string, unknown> = {},
  screenshot: Parameters<typeof domScreenshot>[1] = {},
): Promise<Record<string, unknown>> {
  const target = request.selector ? document.querySelector(request.selector) : document.documentElement;
  const shot =
    request.screenshot && target instanceof HTMLElement ? await domScreenshot(target, screenshot) : undefined;
  return fitSnapshot({
    url: location.href,
    title: document.title,
    at: Date.now(),
    viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
    ...extra,
    selector: request.selector ?? null,
    found: target !== null,
    ...(request.text && target instanceof HTMLElement ? { text: target.innerText } : {}),
    ...(request.html ? { html: target ? serializeWithShadow(target) : null } : {}),
    ...(request.css ? { css: stylesheetText() } : {}),
    ...(shot ? { screenshot: shot } : {}),
  });
}
