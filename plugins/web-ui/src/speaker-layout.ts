import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { foldPrincipalId } from "../../chassis/src/principal-id.ts";

export function samePrincipal(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b) && foldPrincipalId(a) === foldPrincipalId(b);
}

export function fromSomeoneElse(message: AgentMessage, viewer: string | undefined): boolean {
  const { speakerId, overheard } = message as { speakerId?: string; overheard?: boolean };
  return speakerId ? Boolean(viewer) && !samePrincipal(speakerId, viewer) : Boolean(overheard);
}

export function attributeAuthors(
  messages: readonly AgentMessage[],
  nameOf: (principalId: string) => string | undefined,
): void {
  for (const message of messages) {
    const sent = message as { role?: string; speakerId?: string; authorId?: string; speaker?: string };
    if (sent.role !== "user" && sent.role !== "user-with-attachments") continue;
    sent.speakerId ??= sent.authorId;
    if (sent.speakerId) sent.speaker ??= nameOf(sent.speakerId);
  }
}

function someoneElseTyped(messages: readonly AgentMessage[], viewer: string | undefined): boolean {
  return messages.some((message) => {
    const { role, overheard } = message as { role?: string; overheard?: boolean };
    return (role === "user" || role === "user-with-attachments") && !overheard && fromSomeoneElse(message, viewer);
  });
}

export function speakerLayout(
  messages: readonly AgentMessage[],
  viewer: { user?: string; displayName?: string | null } | null | undefined,
  surface: { inbox: boolean; sideChat: boolean; slackMirror: boolean; readOnly: boolean },
): { labelSpeakers: boolean; groupLayout: boolean } {
  const names = new Set<string>();
  for (const m of messages) {
    const { role, speaker, speakerId } = m as { role?: string; speaker?: string; speakerId?: string };
    if (role !== "user" || samePrincipal(speakerId, viewer?.user)) continue;
    if (typeof speaker === "string" && speaker.trim()) names.add(speaker.trim());
  }
  const typed = someoneElseTyped(messages, viewer?.user);
  const viewerName = viewer?.displayName?.trim().toLowerCase();
  return {
    groupLayout: typed && !surface.inbox && !surface.sideChat && !surface.readOnly,
    labelSpeakers:
      surface.slackMirror ||
      typed ||
      names.size > 1 ||
      (Boolean(viewerName) && [...names].some((n) => n.toLowerCase() !== viewerName)),
  };
}
