import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import type { App } from "../src/api/app.ts";
import { personalScope, type TurnRequest } from "../src/types.ts";

const turn = (externalId: string, kind: "dm" | "channel", threadRef: string): TurnRequest => ({
  surface: "test",
  actor: { externalId },
  conversation: kind === "dm" ? { kind, threadRef } : { kind, threadRef, channelRef: "C1" },
  text: "hi",
});

async function readUntil(app: App, sessionId: string, processId: string, needle: string, cursor = 0) {
  let text = "";
  for (let i = 0; i < 8 && !text.includes(needle); i++) {
    const read = await app.readSessionTerminal(sessionId, processId, "U1", cursor);
    assert.ok(read, "the owner can read their terminal");
    text += read.chunk;
    cursor = read.cursor;
  }
  assert.ok(text.includes(needle), `terminal output never showed ${needle}: ${text}`);
  return cursor;
}

test("the owner gets a real shell on their conversation's computer, and nobody else reaches it", async () => {
  const built = buildApp(testConfig({}));
  try {
    const { app } = built;
    const mine = (await app.turn(turn("U1", "dm", "web:U1:terminal"))).sessionId!;
    const other = (await app.turn(turn("U1", "dm", "web:U1:other"))).sessionId!;
    const channel = (await app.turn(turn("U1", "channel", "C1:1.0"))).sessionId!;

    assert.equal(await built.sandboxResources.resolve(personalScope("U1")), null);
    const opened = await app.openSessionTerminal(mine, "U1", { cols: 90, rows: 20 });
    assert.ok(opened, "the owner can open a terminal in their own conversation");
    assert.ok(await built.sandboxResources.resolve(personalScope("U1")), "opening it sets up the computer");
    const pid = opened.processId;

    await app.writeSessionTerminal(mine, pid, "U1", "echo answer=$((6*7)) cols=$(tput cols)\r");
    const cursor = await readUntil(app, mine, pid, "answer=42 cols=90");
    assert.equal(await app.resizeSessionTerminal(mine, pid, "U1", { cols: 133, rows: 40 }), true);
    await app.writeSessionTerminal(mine, pid, "U1", "echo cols=$(tput cols); sleep 600\r");
    const resized = await readUntil(app, mine, pid, "cols=133", cursor);
    await app.writeSessionTerminal(mine, pid, "U1", "\u0003echo stopped=$((1+1))\r");
    const stopped = await readUntil(app, mine, pid, "stopped=2", resized);
    const bgFile = join(tmpdir(), `qm-terminal-bg-${randomUUID()}`);
    await app.writeSessionTerminal(mine, pid, "U1", `sleep 4242 & echo $! > ${bgFile}; echo bg=$((40+2))\r`);
    await readUntil(app, mine, pid, "bg=42", stopped);
    const background = readFileSync(bgFile, "utf8").trim();

    assert.equal(await app.readSessionTerminal(mine, pid, "U2", 0), null, "another person can't read it");
    assert.equal(await app.writeSessionTerminal(mine, pid, "U2", "id\r"), null, "or type into it");
    assert.equal(await app.readSessionTerminal(other, pid, "U1", 0), null, "it is bound to its conversation");
    assert.equal(await app.openSessionTerminal(mine, "U2", { cols: 80, rows: 24 }), null);
    assert.equal(
      await app.openSessionTerminal(channel, "U1", { cols: 80, rows: 24 }),
      null,
      "shared computers stay off",
    );

    const now = Date.now;
    Date.now = () => now() + 31 * 60_000;
    try {
      assert.equal(
        await app.writeSessionTerminal(mine, pid, "U1", "id\r"),
        null,
        "expiry holds before the reaper runs",
      );
    } finally {
      Date.now = now;
    }

    assert.equal(await app.closeSessionTerminal(mine, pid, "U1"), true);
    for (let i = 0; i < 30 && existsSync(`/proc/${background}`); i++) await sleep(100);
    assert.equal(existsSync(`/proc/${background}`), false, "ending the session ends what it started");
    assert.equal(await app.readSessionTerminal(mine, pid, "U1", 0), null, "a closed terminal can't be reattached");
    assert.equal((await built.processes!.get(pid))?.status, "exited");

    await built.environments.create({ id: personalScope("U1"), ownerActorId: "U1" });
    await built.environments.attach("channel:C1", personalScope("U1"), "U1");
    assert.equal(
      await app.openSessionTerminal(mine, "U1", { cols: 80, rows: 24 }),
      null,
      "a computer other conversations run on is not the owner's alone",
    );
  } finally {
    await built.runtime.stop();
  }
});
