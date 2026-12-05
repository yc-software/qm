import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, settle } from "./deep-link-boot-fixture.ts";

test("the Files page shows every file as a tile, narrows by chip, and takes a dropped file", async () => {
  const day = 86_400_000;
  const file = (id: string, name: string, mimetype: string, age: number, direction = "in") => ({
    id,
    name,
    mimetype,
    sizeBytes: 2048,
    direction,
    createdAt: Date.now() - age,
    ownerScopeId: "personal:tester",
    openable: true,
  });
  const owned = [file("f1", "notes.md", "text/markdown", 1000, "out"), file("f2", "photo.png", "image/png", 40 * day)];
  const uploaded: string[] = [];
  const h = await harness({
    path: "/files",
    contexts: [{ scopeId: "personal:tester", kind: "personal", name: null, sessionCount: 0, lastActivityAt: null }],
    api: (path, init) => {
      if (path.startsWith("/api/files/upload")) {
        uploaded.push(new URL(path, "http://localhost").searchParams.get("name")!);
        owned.unshift(file("f3", "dropped.csv", "text/csv", 0));
        return Response.json({ ok: true });
      }
      if (path.startsWith("/api/files?")) return Response.json({ owned, shared: [] });
      if (init?.method === undefined && path.includes("/content")) return new Response("# Notes");
      return undefined;
    },
  });
  const tiles = () => [...document.querySelectorAll(".file-tile")].map((tile) => tile.getAttribute("aria-label"));
  const chip = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".files-facet")].find(
      (button) => button.textContent!.trim() === label,
    )!;
  const booted = h.boot();
  try {
    await settle(() => tiles().length === 2);
    assert.deepEqual(tiles(), ["notes.md, Made by QM, 2 KB", "photo.png, Added by you, 2 KB"]);
    assert.equal(document.querySelector(".files-shelf h2")?.textContent, "Today1");
    chip("Images").click();
    assert.deepEqual(tiles(), ["photo.png, Added by you, 2 KB"]);
    chip("Images").click();
    chip("Made by QM").click();
    assert.deepEqual(tiles(), ["notes.md, Made by QM, 2 KB"]);
    chip("Made by QM").click();
    const drop = Object.assign(new document.defaultView!.Event("drop", { bubbles: true, cancelable: true }), {
      dataTransfer: {
        types: ["Files"],
        items: [],
        files: [new File(["a,b\n1,2\n"], "dropped.csv", { type: "text/csv" })],
      },
    });
    document.querySelector(".files-page")!.dispatchEvent(drop);
    await settle(() => tiles().length === 3);
    assert.deepEqual(uploaded, ["dropped.csv"]);
    assert.equal(tiles()[0], "dropped.csv, Added by you, 2 KB");
    assert.match(document.querySelector(".files-page [aria-live]")!.textContent!, /Added 1 file\./);
  } finally {
    h.releaseRemoteSplit();
    h.releaseSessions();
    await booted;
    await h.close();
  }
});
