import { html, type TemplateResult } from "lit";
import type { IconNode } from "lucide";
import {
  Repeat,
  Mail,
  Zap,
  Code,
  Bug,
  Shield,
  Calendar,
  MessageSquare,
  ChartNoAxesCombined,
  CheckCircle2,
  BookOpen,
  Rocket,
  Globe,
  Heart,
  Wrench,
} from "lucide";
import { slackMark } from "./slack-mark";
import { icon } from "./icons";

const lucide = (glyph: IconNode) => (size: number) => icon(glyph, size);

export const LOOP_ICONS = [
  { id: "repeat", label: "Loop", draw: lucide(Repeat) },
  { id: "mail", label: "Email", draw: lucide(Mail) },
  { id: "slack", label: "Slack", draw: slackMark },
  { id: "zap", label: "Lightning", draw: lucide(Zap) },
  { id: "code", label: "Code", draw: lucide(Code) },
  { id: "bug", label: "Bug", draw: lucide(Bug) },
  { id: "shield", label: "Shield", draw: lucide(Shield) },
  { id: "calendar", label: "Calendar", draw: lucide(Calendar) },
  { id: "message", label: "Message", draw: lucide(MessageSquare) },
  { id: "chart", label: "Chart", draw: lucide(ChartNoAxesCombined) },
  { id: "check", label: "Check", draw: lucide(CheckCircle2) },
  { id: "book", label: "Book", draw: lucide(BookOpen) },
  { id: "rocket", label: "Rocket", draw: lucide(Rocket) },
  { id: "globe", label: "Globe", draw: lucide(Globe) },
  { id: "heart", label: "Heart", draw: lucide(Heart) },
  { id: "wrench", label: "Wrench", draw: lucide(Wrench) },
];

export function loopIcon(loop: { icon?: string; source?: string; sources?: string[] }, size = 16): TemplateResult {
  if (loop.icon?.startsWith("data:image/png;base64,")) {
    return html`<span class="loop-icon" aria-hidden="true"
      ><img src=${loop.icon} width=${size} height=${size} alt=""
    /></span>`;
  }
  const source = loop.source ?? loop.sources?.[0];
  const fallback = ({ gmail: "mail", slack: "slack" } as Record<string, string>)[source ?? ""] ?? "repeat";
  const choice =
    LOOP_ICONS.find((entry) => entry.id === (loop.icon ?? fallback)) ??
    LOOP_ICONS.find((entry) => entry.id === fallback)!;
  return html`<span class="loop-icon" aria-hidden="true">${choice.draw(size)}</span>`;
}

export async function readLoopIcon(file: File): Promise<string> {
  if (file.size > 2 * 1024 * 1024) throw new Error("Choose an image smaller than 2 MB.");
  if (!["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"].includes(file.type))
    throw new Error("Choose a PNG, JPEG, WebP, GIF, or SVG image.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("This image has no visible size.");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image uploads are unavailable in this browser.");
    const scale = Math.min(96 / image.naturalWidth, 96 / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.drawImage(image, (96 - width) / 2, (96 - height) / 2, width, height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}
