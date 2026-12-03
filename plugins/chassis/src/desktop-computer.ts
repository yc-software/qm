export const desktopComputerTool = {
  name: "desktop",
  description:
    "Run JavaScript to observe and control apps on the user's Mac through the computer API, or run read-only shell commands there (computer.run) instead of opening Terminal. Prefer an available connector or API when it can complete the task. Top-level await is supported; variables persist between calls within this turn. The first call returns API documentation. Start with await computer.listApps() or await computer.getApp(name). Console output, observations, and screenshots are returned. Set reset to clear JavaScript state. Runs through the QM desktop app open on the person's Mac, whichever app this message came from, but only on messages the person addressed to you themselves; returns an error if no desktop app answers. When the message didn't come from the desktop app, or the person may have more than one Mac open, first call with list set to true (no code) to get each open desktop app's machine id and Mac name, then pass that id as machine to run only on that Mac; a call pinned to a machine that doesn't answer fails instead of running elsewhere.",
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
