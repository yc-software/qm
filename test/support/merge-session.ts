import { randomUUID } from "node:crypto";
import { buildApp, signedConfig } from "./orchestrator-app.ts";
import { scopeId } from "../../src/types.ts";

export async function mergeSession() {
  const built = buildApp(signedConfig());
  const threadRef = randomUUID();
  const scope = scopeId("personal", "U1");
  const { id: sessionId } = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
  const userReply = (text: string) =>
    built.sessions.append(
      { sessionId, turnId: randomUUID() },
      { kind: "UserMessage", text, body: { speakerId: "U1" } },
    );
  return { built, sessions: built.sessions, sessionId, threadRef, userReply };
}

export const hiddenMessages = (length: number) =>
  Array.from({ length }, () => ({ kind: "UserMessage" as const, hidden: true, text: "Worker", body: {} }));
