import { setTimeout as sleep } from "node:timers/promises";
import { CliError, dim, note } from "../log.ts";

interface Session {
  id: string;
  threadRef: string;
  scopeId: string;
}

interface Run {
  status: string;
  result: { status: string; reply?: string; reason?: string } | null;
}

export async function runChat(text: string | undefined, sessionId: string | undefined): Promise<void> {
  const { QM_URL, QM_TOKEN } = process.env;
  if (!text?.trim()) throw new CliError("chat needs a message", { clause: "cli.invocation" });
  if (!QM_URL || !QM_TOKEN)
    throw new CliError("chat needs QM_URL and QM_TOKEN; create a personal token in QM Settings", {
      clause: "cli.invocation",
    });
  const call = async <T>(path: string, body?: object): Promise<T> => {
    const response = await fetch(new URL(path, QM_URL), {
      headers: { authorization: `Bearer ${QM_TOKEN}`, "content-type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const answer = await response.text();
    if (!response.ok) throw new CliError(`${path} answered ${response.status}: ${answer}`);
    return JSON.parse(answer) as T;
  };
  const { session } = sessionId
    ? await call<{ session: Session }>(`/api/sessions/${encodeURIComponent(sessionId)}?tailTurns=1`)
    : await call<{ session: Session }>("/api/sessions", {
        scopeId: (await call<{ personalScope: string }>("/me")).personalScope,
      });
  const link = new URL(`/s/${session.id}`, QM_URL).href;
  console.error(dim(`session ${session.id} · ${link}`));
  const { runId, status } = await call<{ runId?: string; status: string }>("/api/turn", {
    text,
    threadRef: session.threadRef,
    scopeId: session.scopeId,
  });
  if (!runId) return note(status);
  let run = await call<Run>(`/api/runs/${runId}`);
  while (!run.result && run.status !== "failed" && run.status !== "done") {
    await sleep(1000);
    run = await call<Run>(`/api/runs/${runId}`);
  }
  if (run.result?.reply) note(run.result.reply);
  if (run.result?.status === "pending_approval") throw new CliError(`QM needs your approval to continue: ${link}`);
  if (run.status === "failed" || run.result?.status === "failed" || run.result?.status === "refused")
    throw new CliError(run.result?.reason ?? `the run failed: ${link}`);
}
