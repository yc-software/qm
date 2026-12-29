import { setTimeout as sleep } from "node:timers/promises";
import { CliError, dim, note } from "../log.ts";

interface Session {
  id: string;
  threadRef: string;
  scopeId: string;
}

interface TurnResult {
  status: string;
  reply?: string;
  reason?: string;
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
  const turn = await call<TurnResult & { runId?: string }>("/api/turn", {
    text,
    threadRef: session.threadRef,
    scopeId: session.scopeId,
  });
  let result: TurnResult | null = turn.runId ? null : turn;
  while (!result) {
    const run = await call<{ status: string; result: TurnResult | null }>(`/api/runs/${turn.runId}`);
    result = run.result ?? (run.status === "failed" || run.status === "done" ? { status: run.status } : null);
    if (!result) await sleep(1000);
  }
  if (result.reply) note(result.reply);
  if (result.status === "pending_approval") throw new CliError(`QM needs your approval to continue: ${link}`);
  if (result.status === "failed" || result.status === "refused")
    throw new CliError(result.reason ?? `the turn ${result.status}: ${link}`);
}
