import assert from "node:assert/strict";
import { mock, test } from "node:test";

let windows = 0;
let shell;
const ran = [];
const ipcMain = { handle: (name, handler) => (ipcMain[name] = handler) };
const mainFrame = { url: new URL("../runtime.html", import.meta.url).href };
const values = { "__drain()": { text: "", images: [] }, __docs: "DOCS" };
const evaluate = async (_method, { expression }) => {
  if (expression.startsWith("$")) await shell(expression);
  return expression in values
    ? { result: { value: values[expression] } }
    : { result: { type: "number", description: expression } };
};
class Window {
  webContents = { setWindowOpenHandler() {}, on() {}, mainFrame, debugger: { attach() {}, sendCommand: evaluate } };
  constructor() {
    windows++;
    shell = (command) => ipcMain["qm:runtime-shell"]({ sender: this.webContents, senderFrame: mainFrame }, { command });
  }
  loadFile = async () => {};
  isDestroyed = () => false;
  destroy() {}
}
const partition = { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {} };
mock.module("electron", {
  namedExports: { BrowserWindow: Window, ipcMain, session: { fromPartition: () => partition } },
});
mock.module("../desk.mjs", { namedExports: { desk: { stop() {}, request: async () => ({}) } } });
const runShell = async (...a) => ran.push(`${JSON.stringify(a[3])} ${a[0]}`);
mock.module("../shell.mjs", {
  namedExports: { stopShell() {}, runShell, changingCommands: () => [], onChangingCommands() {} },
});
mock.module("../meeting-tray.mjs", { namedExports: { trayCommands() {} } });
const { callComputer, registerComputerRuntime, stopComputer } = await import("../runtime.mjs");
registerComputerRuntime((reply) => reply);
const run = async (code, client, extra) => (await callComputer({ code, ...extra }, client, Date.now() + 3e4)).content;

test("the next turn takes over the computer right after the last one, with fresh state", async () => {
  assert.match(await run("1", "w:a"), /^DOCS[\s\S]*=> 1/);
  assert.doesNotMatch(await run("2", "w:a"), /DOCS/);
  const opened = windows;
  assert.match(await run("3", "w:b"), /^DOCS[\s\S]*=> 3/);
  assert.equal(windows, opened + 1);
  stopComputer("w:b");
  await assert.rejects(run("4", "w:b"), /Desktop turn has ended/);
  assert.match(await run("5", "w:c"), /=> 5/);
});

test("only an unsandboxed call's own commands skip the sandbox, in a fresh runtime", async () => {
  await run("$ ls", "w:d");
  const opened = windows;
  assert.doesNotMatch(await run("$ git push", "w:d", { unsandboxed: true }), /DOCS/);
  await run("$ npm test", "w:d", { folder: "/p", commandPrefix: "npm test" });
  assert.deepEqual(
    [windows - opened, ran],
    [1, ["{} $ ls", '{"unsandboxed":true} $ git push', '{"folder":"/p","commandPrefix":"npm test"} $ npm test']],
  );
  await assert.rejects(run("1", "w:d", { folder: "/p", unsandboxed: true }), /neither combines with unsandboxed/);
});
