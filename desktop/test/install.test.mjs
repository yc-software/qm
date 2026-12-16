import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultWorkspace, takeInstallHandoff } from "../install.mjs";

test("the installer's workspace handoff is read once and only with a safe address and token", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "qm-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const handoff = (value) => writeFile(path.join(directory, "install.json"), JSON.stringify(value));
  assert.equal(await takeInstallHandoff(directory), undefined);
  await handoff({ url: "https://qm.example.com/", token: "abc.DEF-_1" });
  assert.deepEqual(await takeInstallHandoff(directory), { url: "https://qm.example.com/", token: "abc.DEF-_1" });
  assert.deepEqual(await readdir(directory), []);
  await handoff({ url: "https://qm.example.com/", token: "abc", company: "42" });
  assert.deepEqual(await takeInstallHandoff(directory), {
    url: "https://qm.example.com/",
    token: "abc",
    company: "42",
  });
  await handoff({ url: "https://qm.example.com/", company: "" });
  assert.deepEqual(await takeInstallHandoff(directory), { url: "https://qm.example.com/" });
  await handoff({ url: "https://qm.example.com/", token: "bad token\n" });
  assert.deepEqual(await takeInstallHandoff(directory), { url: "https://qm.example.com/" });
  await handoff({ url: "http://qm.example.com/", token: "abc" });
  assert.equal(await takeInstallHandoff(directory), undefined);
  assert.deepEqual(await readdir(directory), []);
  assert.equal(await defaultWorkspace(directory), undefined);
  await writeFile(path.join(directory, "workspace.json"), JSON.stringify({ url: "https://qm.example.com" }));
  assert.equal(await defaultWorkspace(directory), "https://qm.example.com/");
});
