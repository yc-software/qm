import { reportHandledError } from "./browser-errors";

const PICTURE_ROOT = "all:revert!important;width:360px!important;height:220px!important";
const PICTURE_STILL =
  "*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;animation-fill-mode:forwards!important}";

const pictures = new Map<string, { width: number; png: Promise<Blob> }>();

async function drawPicture(src: string, width: number): Promise<Blob> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  page.body.style.height = "220px";
  const drawn = new XMLSerializer().serializeToString(page.documentElement);
  const vector = document.createElement("img");
  await new Promise((done, fail) => {
    vector.onload = done;
    vector.onerror = () => fail(new Error("the thumbnail is not a drawable picture"));
    vector.src = `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="220" style="${PICTURE_ROOT}"><style>${PICTURE_STILL}</style><foreignObject width="360" height="220">${drawn}</foreignObject></svg>`,
    )}`;
  });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = Math.ceil((width * 220) / 360);
  const pen = canvas.getContext("2d")!;
  pen.fillStyle = "#fff";
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.drawImage(vector, 0, 0, canvas.width, canvas.height);
  const picture = await new Promise<Blob | null>((done) => canvas.toBlob(done));
  if (!picture) throw new Error(`a ${canvas.width}x${canvas.height} canvas exported no picture`);
  return picture;
}

async function showPicture(thumb: Element, slotWidth: number): Promise<void> {
  const src = thumb.getAttribute("src")!;
  const screen = thumb.appendChild(document.createElement("canvas"));
  const width = Math.round(Math.ceil(slotWidth) * devicePixelRatio);
  const kept = pictures.get(src);
  const picture = kept && kept.width >= width ? kept : { width, png: drawPicture(src, width) };
  pictures.set(src, picture);
  try {
    const bitmap = await createImageBitmap(await picture.png);
    if (screen.isConnected) {
      screen.width = bitmap.width;
      screen.height = bitmap.height;
      screen.getContext("2d")!.drawImage(bitmap, 0, 0);
    }
    bitmap.close();
  } catch (e) {
    if (pictures.get(src) === picture) pictures.delete(src);
    screen.hidden = true;
    reportHandledError("web:app_thumbnail", new Error(`app thumbnail ${src} did not draw`, { cause: e }));
  }
}

let nearView: IntersectionObserver | undefined;

function showNearView(entries: IntersectionObserverEntry[]): void {
  for (const { isIntersecting, target, boundingClientRect } of entries) {
    if (!isIntersecting) target.replaceChildren();
    else if (!target.firstElementChild) void showPicture(target, boundingClientRect.width);
  }
}

export function watchAppThumbs(root: HTMLElement): void {
  nearView?.disconnect();
  nearView = new IntersectionObserver(showNearView, { root, rootMargin: "100% 0px" });
}

class AppThumb extends HTMLElement {
  connectedCallback(): void {
    nearView?.observe(this);
  }

  disconnectedCallback(): void {
    nearView?.unobserve(this);
  }
}

if (!customElements.get("qm-app-thumb")) customElements.define("qm-app-thumb", AppThumb);
