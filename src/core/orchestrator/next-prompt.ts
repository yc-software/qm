import type { Agent } from "../../agent/agent.ts";
import { CHAT_VOICE_PROFILE_PROMPT, NEXT_PROMPT_PROMPT } from "../../agent/next-prompt-prompt.ts";
import { recordErrorInBinding, type ErrorLog } from "../../admin/error-log.ts";
import { personIds } from "../../directory/person.ts";
import {
  artifactPath,
  fileArtifactId,
  latestOwnedFile,
  type FileArtifactStore,
} from "../../files/file-artifact-store.ts";
import { ownsMainChat } from "../../sessions/main-chat.ts";
import type { SessionStore } from "../../sessions/session-store.ts";
import type { TranscriptSource } from "../../sessions/transcript-source.ts";
import type { Tenant } from "../../tenants/context.ts";
import { scopeId, type Session } from "../../types.ts";
import { errMessage } from "../../util/errors.ts";
import { promptText } from "../../util/text.ts";
import { renderNextPromptTranscript, stripTurnBoilerplate } from "./turn-helpers.ts";

export const CHAT_VOICE_PROFILE_NAME = "chat-voice-profile.md";

const READ_ITEMS = 20;
const PROFILE_REFRESH_MS = 24 * 60 * 60_000;
const PROFILE_SAMPLE_PROMPTS = 200;
const PROFILE_REPLY_TAIL_CHARS = 400;

export function createNextPromptSuggester(deps: {
  agent: Pick<Agent, "suggestNextPrompt">;
  files: Pick<FileArtifactStore, "listOwnedByScopes" | "open" | "put" | "delete">;
  sessions: Pick<SessionStore, "recentPrompts" | "clearedSeq">;
  transcripts: TranscriptSource;
  errors: Pick<ErrorLog, "record"> | undefined;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const rebuildStartedAt = new Map<string, number>();
  const fail = (session: Session, code: string) => (e: unknown) =>
    recordErrorInBinding(
      deps.errors,
      { category: "next_prompt", code, message: errMessage(e), scopeLabel: session.scopeId, sessionId: session.id },
      e,
    );

  const rebuildProfile = async (
    complete: NonNullable<Agent["suggestNextPrompt"]>,
    tenant: Tenant,
    principalId: string,
    previousId: string | undefined,
  ) => {
    const prompts = await deps.sessions.recentPrompts(tenant, personIds(principalId), PROFILE_SAMPLE_PROMPTS);
    const samples = prompts.flatMap(({ text, repliedTo }) => {
      const typed = stripTurnBoilerplate(text).trim();
      const reply = repliedTo?.trim().slice(-PROFILE_REPLY_TAIL_CHARS);
      return typed ? [`${reply ? `Assistant: …${reply}\n` : ""}Person: ${typed}`] : [];
    });
    if (samples.length === 0) return;
    const profile = await complete(CHAT_VOICE_PROFILE_PROMPT, samples.join("\n\n---\n\n"));
    if (!profile) return;
    const id = fileArtifactId(`${CHAT_VOICE_PROFILE_NAME}:${principalId}:${now()}`, "out", 0);
    await deps.files.put({
      id,
      ownerScopeId: scopeId("personal", principalId),
      createdBy: principalId,
      name: CHAT_VOICE_PROFILE_NAME,
      path: artifactPath(id, CHAT_VOICE_PROFILE_NAME),
      mimetype: "text/markdown",
      data: Buffer.from(profile),
      direction: "out",
    });
    if (previousId) await deps.files.delete(previousId);
  };

  const loadProfile = async (
    complete: NonNullable<Agent["suggestNextPrompt"]>,
    tenant: Tenant,
    session: Session,
    principalId: string,
  ): Promise<string | undefined> => {
    const current = await latestOwnedFile(deps.files, scopeId("personal", principalId), CHAT_VOICE_PROFILE_NAME);
    const stale = now() - PROFILE_REFRESH_MS;
    if ((current?.artifact.createdAt ?? 0) < stale && (rebuildStartedAt.get(principalId) ?? 0) < stale) {
      rebuildStartedAt.set(principalId, now());
      void rebuildProfile(complete, tenant, principalId, current?.artifact.id).catch(fail(session, "profile_failed"));
    }
    return current?.text || undefined;
  };

  return {
    async suggest(tenant: Tenant, session: Session, principalId: string): Promise<string | null> {
      const complete = deps.agent.suggestNextPrompt?.bind(deps.agent);
      if (!complete) return null;
      const recent = await deps.transcripts.forViewer(session.id, principalId, {
        messagesOnly: true,
        sinceSeq: ownsMainChat(principalId, session, session.personaId)
          ? (await deps.sessions.clearedSeq(session.id)) + 1
          : undefined,
        limit: READ_ITEMS,
      });
      const transcript = renderNextPromptTranscript(recent.items);
      if (!transcript) return null;
      try {
        const profile = await loadProfile(complete, tenant, session, principalId);
        const input = profile
          ? `<voice-profile>\n${promptText(profile)}\n</voice-profile>\n\n${transcript}`
          : transcript;
        return (await complete(NEXT_PROMPT_PROMPT, input)) ?? null;
      } catch (e) {
        fail(session, "generation_failed")(e);
        return null;
      }
    },
  };
}
