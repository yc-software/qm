import { html, nothing, type TemplateResult } from "lit";
import { TriangleAlert } from "lucide";
import { errMessage, swallow } from "../../chassis/src/errors";
import { stopThreadRun } from "./core-bridge";
import { goalElapsedLabel } from "./goal-strip";
import { icon } from "./icons";
import { workingMark } from "./sessions";
import type { SubagentRow } from "./subagent-activity";

interface SubagentStop {
  state: "stopping" | "failed";
  run: number | undefined;
  error?: string;
}

const STOP_LABEL = { idle: "Stop", stopping: "Stopping…", failed: "Couldn't stop" };

const STATE_LABEL: Record<SubagentRow["state"], string> = {
  working: "working",
  waiting: "waiting",
  done: "done",
  failed: "failed",
};

export function subagentRowTpl(
  row: SubagentRow,
  open: () => void,
  controls: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  const elapsed = goalElapsedLabel(row.startedAt, row.endedAt ?? Date.now());
  const title = row.session.title?.trim() || "Subagent";
  return html`<div class="subagent-row ${row.state}" style=${`--subagent-depth:${row.depth - 1}`}>
    <button type="button" class="subagent-row-head" @click=${open}>
      ${row.state === "working" ? workingMark() : nothing}
      ${row.state === "failed" ? html`<span class="subagent-failed-mark">${icon(TriangleAlert, 12)}</span>` : nothing}
      <span class="subagent-row-title" dir="auto">${title}</span>
      ${
        row.state === "working" && row.session.purpose
          ? html`<span class="subagent-row-purpose" dir="auto">${row.session.purpose}</span>`
          : nothing
      }
      <span class="subagent-row-meta"
        >${row.state === "working" ? elapsed : `${STATE_LABEL[row.state]} · ${elapsed}`}</span
      >
    </button>
    ${controls}
  </div>`;
}

export function createSubagentStops(redraw: () => void, refresh: (rootId: string) => void) {
  const stops = new Map<string, SubagentStop>();

  async function stopSubagent(rootId: string, row: SubagentRow): Promise<void> {
    const { id, threadRef, workingSince } = row.session;
    if (stops.get(id)?.state === "stopping") return;
    const stop: SubagentStop = { state: "stopping", run: workingSince };
    stops.set(id, stop);
    redraw();
    try {
      if ((await stopThreadRun(threadRef)) === "ended" && stops.get(id) === stop) stops.delete(id);
      refresh(rootId);
    } catch (err) {
      swallow("web-ui: subagent stop", err);
      if (stops.get(id) === stop) {
        stop.state = "failed";
        stop.error = errMessage(err, "Could not stop the subagent.");
      }
    }
    redraw();
  }

  return {
    prune(rows: readonly SubagentRow[]): void {
      for (const [id, stop] of stops) {
        const row = rows.find((candidate) => candidate.session.id === id && candidate.state === "working");
        const run = row?.session.workingSince;
        if (!row || (stop.run !== undefined && run !== undefined && run !== stop.run)) stops.delete(id);
      }
    },
    control(rootId: string, row: SubagentRow): TemplateResult | typeof nothing {
      if (row.state !== "working") return nothing;
      const { state: stop, error } = stops.get(row.session.id) ?? {};
      return html`<button
        type="button"
        class="subagent-row-action"
        title=${error ?? nothing}
        ?disabled=${stop === "stopping"}
        @click=${() => void stopSubagent(rootId, row)}
      >
        ${STOP_LABEL[stop ?? "idle"]}
      </button>`;
    },
  };
}
