export const desktopComputerTool = {
  name: "desktop",
  description:
    "Run JavaScript on the user's Mac through the computer API: shell commands (computer.run), or observing and controlling app windows. When what you need lives in files, settings or processes (a folder, an app's local data or history, logs, a config, a repo), use computer.run first: find it with mdfind, find or ls and read it with cat, rg, jq or sqlite3. computer.run is sandboxed (no writes outside the temporary folder, no network). Once the person has approved it, use Terminal for commands it blocks, such as editing files, git push, curl or aws. Drive app windows for what has no file or command form, or when the person wants to watch it happen. Prefer an available connector or API when it can complete the task. Top-level await is supported; variables persist between calls within this turn. The first call returns API documentation. Start with await computer.run(command) to inspect the Mac, or await computer.getApp(name) to drive an app. Console output, observations, and screenshots are returned. Set reset to clear JavaScript state. Runs through the QM desktop app open on the person's Mac, whichever app this message came from, but only on messages the person addressed to you themselves; returns an error if no desktop app answers. When the person may have more than one Mac open, call with list set to true (no code) to get each open desktop app's machine id and Mac name, then pass that id as machine to run only on that Mac; a call pinned to a machine that doesn't answer fails instead of running elsewhere.",
  timeoutMs: 60_000,
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", maxLength: 100_000 },
      title: { type: "string" },
      reset: { type: "boolean" },
      list: { type: "boolean" },
      machine: { type: "string" },
    },
    additionalProperties: false,
  },
};
