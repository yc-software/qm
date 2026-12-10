import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

const userData = mkdtempSync(path.join(os.tmpdir(), "qm-user-data-"));
const prompts = [];
const answers = [];
let trayMenu;
mock.module("electron", {
  namedExports: {
    app: { getPath: () => userData, focus() {} },
    dialog: {
      showMessageBox: async (options) => {
        prompts.push(options);
        return { response: answers.shift() };
      },
    },
    Menu: { buildFromTemplate: (items) => items },
    nativeImage: { createFromPath: () => ({ setTemplateImage() {} }) },
    Tray: class {
      setTitle() {}
      setToolTip() {}
      setContextMenu(menu) {
        trayMenu = menu;
      }
      destroy() {
        trayMenu = undefined;
      }
    },
  },
});
const { approvedFolders, foldersMenu, onFoldersChanged, runLocalCommand } = await import("../local-commands.mjs");

const project = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qm-project-")));
const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qm-outside-")));
mkdirSync(path.join(project, "src"));
symlinkSync(outside, path.join(project, "escape"));
const audit = () =>
  readFileSync(path.join(userData, "local-commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const soon = () => Date.now() + 10_000;

test("a folder is asked about once, covers its subfolders, and never through a symlink out of it", async () => {
  answers.push(0, 2);
  assert.equal((await runLocalCommand("pwd", project, soon())).stdout, `${project}\n`);
  assert.equal(prompts[0].message, `Let QM run commands in ${project}?`);
  assert.deepEqual(approvedFolders(), [project]);
  assert.equal((await runLocalCommand("pwd", path.join(project, "src"), soon())).stdout, `${project}/src\n`);
  assert.equal(prompts.length, 1);
  await assert.rejects(runLocalCommand("touch x", path.join(project, "escape"), soon()), {
    message: `The person did not allow QM to run commands in ${outside}`,
  });
  assert.equal(prompts.length, 2);
  await assert.rejects(runLocalCommand("ls", os.homedir(), soon()), /only in a project folder, not ~/);
  assert.deepEqual(
    audit().map(({ cwd, root, approval, exitCode, error }) => [cwd, root, approval, exitCode ?? error]),
    [
      [project, project, "always", 0],
      [`${project}/src`, project, "saved", 0],
      [outside, undefined, "denied", `The person did not allow QM to run commands in ${outside}`],
      [
        os.homedir(),
        undefined,
        undefined,
        `QM asks to run local commands only in a project folder, not ~; pass one as cwd`,
      ],
    ],
  );
});

test("the menu bar shows a running command, stops it, and revokes folders", async () => {
  const running = runLocalCommand("sleep 30", project, soon());
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(trayMenu[0].label, "sleep 30");
  trayMenu.at(-1).click();
  assert.equal((await running).signal, "SIGTERM");
  assert.equal(trayMenu, undefined);
  assert.equal(audit().at(-1).stoppedByPerson, true);
  let changed = 0;
  onFoldersChanged(() => changed++);
  foldersMenu().submenu[0].submenu[0].click();
  assert.deepEqual(approvedFolders(), []);
  assert.equal(changed, 1);
});
