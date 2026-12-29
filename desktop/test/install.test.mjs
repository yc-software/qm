import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readInstance, saveInstance, takeInstallHandoff } from "../install.mjs";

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
  const instance = path.join(directory, "instance.json");
  await saveInstance(instance, "https://qm.example.com/", "42");
  assert.deepEqual(await readInstance(instance), {
    url: "https://qm.example.com/",
    workspaces: ["https://qm.example.com/"],
    pendingCompany: "42",
  });
  await saveInstance(instance, "https://qm.example.com/");
  assert.deepEqual(await readInstance(instance), {
    url: "https://qm.example.com/",
    workspaces: ["https://qm.example.com/"],
  });
  await saveInstance(instance, "https://two.example.com/s/1", undefined, ["https://qm.example.com/"]);
  assert.deepEqual((await readInstance(instance)).workspaces, ["https://qm.example.com/", "https://two.example.com/"]);
  await writeFile(
    instance,
    JSON.stringify({
      url: "https://two.example.com/",
      workspaces: ["http://evil.example/", "https://qm.example.com/x", 7],
    }),
  );
  assert.deepEqual(
    (await readInstance(instance)).workspaces,
    ["https://qm.example.com/", "https://two.example.com/"],
    "an older or hand-edited file keeps only usable origins and always includes the current one",
  );
});
