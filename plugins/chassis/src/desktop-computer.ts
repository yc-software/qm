export const desktopComputerTool = {
  name: "desktop",
  description:
    "Run JavaScript on the user's Mac through the computer API: shell commands (computer.run), or observing and controlling app windows. When what you need lives in files, settings or processes (a folder, an app's local data or history, logs, a config, a repo), use computer.run first: find it with mdfind, find or ls and read it with cat, rg, jq or sqlite3. computer.run is sandboxed by default: it reads files (except credential folders such as ~/.ssh) and runs programs without asking, but cannot write outside the temporary folder or reach the network. To edit, build or test in a project, set folder to its real path: once the person allows it, commands whose cwd is inside it can write there, still without network. Add commandPrefix (e.g. \"npm install\") to also let commands starting with it reach the network there. The person can allow a folder and commandPrefix always, so later calls with the same ones run without asking. For anything else (writes elsewhere, credentials, git push over SSH), set unsandboxed to true: the person approves that exact call, then its commands run in their login shell with full access. Batch such commands into one call, and use these rather than Terminal. Drive app windows only for what has no file or command form, or when the person wants to watch it happen. Prefer an available connector or API when it can complete the task. Top-level await is supported; variables persist between calls within this turn. The first call returns API documentation. Start with await computer.run(command) to inspect the Mac, or await computer.getApp(name) to drive an app. Console output, observations, and screenshots are returned. Set reset to clear JavaScript state. Runs through the QM desktop app open on the person's Mac, whichever app this message came from, but only on messages the person addressed to you themselves; returns an error if no desktop app answers. When the person may have more than one Mac open, call with list set to true (no code) to get each open desktop app's machine id and Mac name, then pass that id as machine to run only on that Mac; a call pinned to a machine that doesn't answer fails instead of running elsewhere.",
  timeoutMs: 60_000,
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", maxLength: 100_000 },
      title: { type: "string" },
      reset: { type: "boolean" },
      list: { type: "boolean" },
      machine: { type: "string" },
      unsandboxed: { type: "boolean" },
      folder: { type: "string" },
      commandPrefix: { type: "string" },
    },
    additionalProperties: false,
  },
  needsApproval: (params: unknown) => {
    const { unsandboxed, folder } = (params ?? {}) as DesktopAccess;
    return unsandboxed === true || folder !== undefined;
  },
  approvalReason: (params: unknown) => {
    const { unsandboxed, folder, commandPrefix } = (params ?? {}) as DesktopAccess;
    if (unsandboxed === true)
      return "this call runs commands on the person's Mac outside the sandbox, with full access to their files and the network";
    if (commandPrefix === undefined)
      return `this call lets sandboxed commands on the person's Mac change files in ${String(folder)}, without network access`;
    return `this call lets sandboxed \`${String(commandPrefix)}\` commands on the person's Mac change files in ${String(folder)} and reach the network`;
  },
  approvalGrant: async (
    params: unknown,
    context?: {
      desktopInstallation?: (machine?: string) => Promise<{ id: string; name?: string; implied?: true } | undefined>;
    },
  ) => {
    const { machine, unsandboxed, folder, commandPrefix } = (params ?? {}) as DesktopAccess;
    const access = grantedAccess(unsandboxed, folder, commandPrefix);
    const named = typeof machine === "string" && machine !== "" ? machine : undefined;
    const mac = await context?.desktopInstallation?.(named);
    const id = mac?.id ?? named;
    if (!id) return { unit: access.unit, covers: `${access.covers} on your Mac`, widest: "session" as const };
    const offer = mac?.name
      ? {
          covers: `${access.covers} on ${mac.name}`,
          ...(unsandboxed === true
            ? { caution: "These commands have full access to your files and the network." }
            : {}),
        }
      : undefined;
    return {
      unit: `${access.unit}:${id}`,
      ...offer,
      widest: offer ? ("always" as const) : ("session" as const),
      ...(mac?.implied ? { params: { ...(params as Record<string, unknown>), machine: mac.id } } : {}),
    };
  },
};

function grantedAccess(unsandboxed: unknown, folder: unknown, commandPrefix: unknown) {
  if (unsandboxed === true) return { unit: "desktop:unsandboxed", covers: "Unsandboxed commands" };
  if (commandPrefix === undefined)
    return {
      unit: `desktop:folder:${JSON.stringify(folder)}`,
      covers: `Sandboxed commands that change files in ${String(folder)}`,
    };
  return {
    unit: `desktop:folder:${JSON.stringify([folder, commandPrefix])}`,
    covers: `Sandboxed commands starting with "${String(commandPrefix)}" that change files in ${String(folder)} and reach the network`,
  };
}

interface DesktopAccess {
  machine?: unknown;
  unsandboxed?: unknown;
  folder?: unknown;
  commandPrefix?: unknown;
}
