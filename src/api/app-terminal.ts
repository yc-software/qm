import { CONFIG_DEFAULTS } from "../config.ts";
import { attestableAudience } from "../directory/person.ts";
import { computerServesOnly } from "../environments/environment-store.ts";
import { isSidebarSession } from "../sessions/session-syscalls.ts";
import type { Session } from "../types.ts";
import type { ProcessRecord } from "../processes/process-registry.ts";
import { readProcessOutput, startRegisteredProcess, withProcessSandbox } from "../processes/process-sandbox.ts";
import { ProcessSessionGoneError, processSessionDir } from "../sandbox/exec-process-session.ts";
import { supportsProcessSessions, type ProcessSandbox, type SandboxHandle } from "../sandbox/sandbox.ts";
import { createFirstDefault } from "../sandbox/sandbox-resources.ts";
import { swallowAs } from "../util/errors.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { AppDeps, SessionTerminalOutput, TerminalSize } from "./app-types.ts";

const TERMINAL_TTL_MS = CONFIG_DEFAULTS.backgroundJobTtlSec * 1000;
const READ_WAIT_MS = 15_000;
const MAX_WINDOW_SIZE = 65_535;

const END_SESSION = `end_session() { i=0; while [ ! -s "$d/shell" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; s=$(cat "$d/shell" 2>/dev/null) || return 0; for f in /proc/[0-9]*/stat; do r=$(cat "$f" 2>/dev/null) || continue; r=\${r##*) }; set -- $r; [ "$4" = "$s" ] || continue; p=\${f#/proc/}; kill -KILL "\${p%/stat}" 2>/dev/null; done; }`;

const terminalCommand = ({ cols, rows }: TerminalSize): string =>
  [
    `command -v script >/dev/null || { echo "This computer has no 'script' command (util-linux), which the terminal needs."; exit 127; }`,
    `d=$(dirname "$0")`,
    END_SESSION,
    `trap 'kill -KILL $spid 2>/dev/null; end_session; exit 143' TERM HUP`,
    `exec 3<&0`,
    `set -m`,
    `script -qfc "stty rows ${rows} cols ${cols}; echo \\$\\$ > '$d/shell'; tty > '$d/tty'; exec \${SHELL:-bash} -il" /dev/null <&3 &`,
    `spid=$!`,
    `wait $spid`,
    `end_session`,
  ].join("\n");

export function terminalSize(value: unknown): TerminalSize | null {
  const { cols, rows } = (value ?? {}) as Record<string, unknown>;
  const valid = (n: unknown): n is number =>
    Number.isInteger(n) && (n as number) > 0 && (n as number) <= MAX_WINDOW_SIZE;
  return valid(cols) && valid(rows) ? { cols, rows } : null;
}

export function createTerminalMethods(deps: AppDeps, h: AppHelpers) {
  async function runsOnOwnComputer(session: Session): Promise<boolean> {
    if (session.ephemeral || session.spawnMeta?.isolation?.sandboxId || !isSidebarSession(session)) return false;
    return computerServesOnly(deps.environments, session.scopeId);
  }

  async function ownedSession(sessionId: string, viewer: string) {
    if (!deps.processes || !supportsProcessSessions(deps.sandbox)) return null;
    if (!deps.identity.isInternal(deps.identity.classify(viewer))) return null;
    const session = await h.sessionForViewer(sessionId, viewer);
    if (!session || !attestableAudience(viewer, session.scopeId)) return null;
    if (!(await runsOnOwnComputer(session))) return null;
    return { session, sandbox: deps.sandbox, processes: deps.processes };
  }

  async function ownedTerminal(sessionId: string, processId: string, viewer: string) {
    const owned = await ownedSession(sessionId, viewer);
    if (!owned) return null;
    const rec = await owned.processes.get(processId);
    if (
      !rec?.sandboxId ||
      rec.kind !== "terminal" ||
      rec.status !== "running" ||
      rec.expiresAt <= Date.now() ||
      rec.sessionRef !== owned.session.threadRef ||
      rec.scopeId !== owned.session.scopeId
    )
      return null;
    return { ...owned, rec };
  }

  async function withTerminal<T>(
    sessionId: string,
    processId: string,
    viewer: string,
    use: (sandbox: ProcessSandbox, handle: SandboxHandle, rec: ProcessRecord) => Promise<T>,
  ): Promise<T | null> {
    const terminal = await ownedTerminal(sessionId, processId, viewer);
    if (!terminal) return null;
    return withProcessSandbox(terminal.sandbox, terminal.rec, (handle) => use(terminal.sandbox, handle, terminal.rec));
  }

  async function ensureComputer(viewer: string, scopeId: ProcessRecord["scopeId"]): Promise<string> {
    const { resource, created } = await createFirstDefault(deps.sandboxResources, deps.advisoryLock, viewer, scopeId);
    if (created)
      h.recordAudit({
        at: Date.now(),
        principalId: viewer,
        action: "scoped.default_created",
        resource: `sandbox:${resource.id}`,
        scopeLabel: scopeId,
        detail: `backend ${resource.backend}`,
      });
    return resource.id;
  }

  return {
    async openSessionTerminal(sessionId: string, viewer: string, size: TerminalSize) {
      const owned = await ownedSession(sessionId, viewer);
      if (!owned) return null;
      const { session, sandbox, processes } = owned;
      const sandboxId = await ensureComputer(viewer, session.scopeId);
      await deps.sandboxResources.notePersonUse(sandboxId).then((used) => deps.swarms?.notePersonUse(used));
      return withProcessSandbox(sandbox, { scopeId: session.scopeId, sandboxId }, async (handle) => {
        let launched: string | undefined;
        const register = async (processId: string): Promise<void> => {
          launched = processId;
          await processes.register({
            processId,
            scopeId: session.scopeId,
            sandboxId,
            kind: "terminal",
            command: "terminal",
            ttlMs: TERMINAL_TTL_MS,
            sessionRef: session.threadRef,
          });
        };
        const { processId } = await startRegisteredProcess(sandbox, handle, terminalCommand(size), register, {
          env: { TERM: "xterm-256color" },
        }).catch(async (error: unknown) => {
          if (launched)
            await sandbox
              .run(handle, `d="${processSessionDir(launched)}"\n${END_SESSION}\nend_session`)
              .then((r) => {
                if (r.code !== 0) throw new Error(`exit ${r.code}: ${r.stderr.trim()}`);
              })
              .catch(swallowAs("terminal: end the shell of an unregistered terminal", undefined));
          throw error;
        });
        h.recordAudit({
          at: Date.now(),
          principalId: viewer,
          action: "terminal.open",
          resource: `process:${processId}`,
          scopeLabel: session.scopeId,
          detail: `sandbox ${sandboxId}`,
        });
        return { processId, expiresAt: Date.now() + TERMINAL_TTL_MS };
      });
    },

    async readSessionTerminal(
      sessionId: string,
      processId: string,
      viewer: string,
      sinceCursor: number,
    ): Promise<SessionTerminalOutput | null> {
      const terminal = await ownedTerminal(sessionId, processId, viewer);
      if (!terminal) return null;
      const waitMs = Math.min(READ_WAIT_MS, terminal.rec.expiresAt - Date.now());
      const read = await readProcessOutput(terminal.sandbox, terminal.rec, sinceCursor, waitMs, {
        keepWarm: true,
        homeUnchanged: true,
      });
      if (terminal.rec.expiresAt <= Date.now()) return null;
      if (read.state === "exited" && !read.chunk) await terminal.processes.markStatus(processId, "exited");
      return { ...read, expiresAt: terminal.rec.expiresAt };
    },

    writeSessionTerminal(sessionId: string, processId: string, viewer: string, data: string) {
      return withTerminal(sessionId, processId, viewer, async (sandbox, handle) => {
        await sandbox.writeStdin(handle, processId, data);
        return true as const;
      });
    },

    resizeSessionTerminal(sessionId: string, processId: string, viewer: string, { cols, rows }: TerminalSize) {
      return withTerminal(sessionId, processId, viewer, async (sandbox, handle) => {
        const tty = `${processSessionDir(processId)}/tty`;
        const r = await sandbox.run(
          handle,
          `i=0; while [ ! -s "${tty}" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; stty -F "$(cat "${tty}")" rows ${rows} cols ${cols}`,
        );
        if (r.code !== 0)
          throw new Error(`terminal resize failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
        return true as const;
      });
    },

    closeSessionTerminal(sessionId: string, processId: string, viewer: string) {
      return withTerminal(sessionId, processId, viewer, async (sandbox, handle, rec) => {
        await sandbox.signalProcess(handle, processId, "TERM").catch((e: unknown) => {
          if (!(e instanceof ProcessSessionGoneError)) throw e;
        });
        await deps.processes!.markStatus(processId, "exited");
        h.recordAudit({
          at: Date.now(),
          principalId: viewer,
          action: "terminal.close",
          resource: `process:${processId}`,
          scopeLabel: rec.scopeId,
        });
        return true as const;
      });
    },
  };
}
