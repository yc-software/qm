import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { AddressFetch } from "../util/network.ts";

const SLACK_APP_ICON_MIN_PX = 512;

export async function slackAppIconPng(fetchImage: AddressFetch, url: string): Promise<Buffer> {
  const res = await fetchImage(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`icon image ${url} returned HTTP ${res.status}`);
  const image = await loadImage(Buffer.from(await res.arrayBuffer()));
  const side = Math.min(image.width, image.height);
  const canvas = createCanvas(SLACK_APP_ICON_MIN_PX, SLACK_APP_ICON_MIN_PX);
  canvas
    .getContext("2d")
    .drawImage(
      image,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      SLACK_APP_ICON_MIN_PX,
      SLACK_APP_ICON_MIN_PX,
    );
  return canvas.encode("png");
}
