import type { CoreSession } from "./core-bridge.ts";
import { automationRunLabel, surfaceOf } from "./session-list.ts";
import { groupDmText } from "./group-dm-label.ts";

export type TitledSession = Pick<CoreSession, "id" | "title" | "type" | "surface" | "channelName">;

export function defaultSessionTitle(s: TitledSession): string {
  const automation = automationRunLabel(s);
  if (automation) return automation;
  const surface = surfaceOf(s);
  if (surface === "web") return "Web chat";
  if (s.type === "channel") return channelLabel(s) ?? "Channel";
  if (s.type === "group") return groupDmText(s.channelName) ?? s.channelName?.trim() ?? "Group DM";
  return surface === "chat" ? "Direct message" : "Untitled chat";
}

export function channelLabel(s: TitledSession): string | null {
  return s.channelName && s.channelName.trim() ? `#${s.channelName.replace(/^#/, "")}` : null;
}

export function sessionTitle(s: TitledSession): string {
  return s.title && s.title.trim() ? s.title : defaultSessionTitle(s);
}
