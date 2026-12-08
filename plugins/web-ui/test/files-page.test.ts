import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, settle } from "./deep-link-boot-fixture.ts";

test("the Files page shows every file as a tile, narrows by chip, and takes dropped folders and pasted files", async () => {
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
        const name = new URL(path, "http://localhost").searchParams.get("name")!;
        uploaded.push(name);
        owned.unshift(file(`up${uploaded.length}`, name, "text/plain", 0));
        return Response.json({ file: owned[0] });
      }
      if (path.startsWith("/api/files?")) return Response.json({ owned, shared: [] });
      if (init?.method === undefined && path.includes("/content")) return new Response("# Notes");
      return undefined;
    },
  });
  const tiles = () => [...document.querySelectorAll(".file-tile")].map((tile) => tile.getAttribute("aria-label"));
  const chip = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".files-facets button")].find(
      (button) => button.textContent!.trim() === label,
    )!;
  const booted = h.boot();
  try {
    await settle(() => tiles().length === 2);
    assert.deepEqual(tiles(), ["notes.md, Made by QM, 2 KB", "photo.png, Added, 2 KB"]);
    assert.equal(document.querySelector(".list-group h2")?.textContent, "Today");
    chip("Images").click();
    assert.deepEqual(tiles(), ["photo.png, Added, 2 KB"]);
    chip("Images").click();
    chip("Made by QM").click();
    assert.deepEqual(tiles(), ["notes.md, Made by QM, 2 KB"]);
    chip("Made by QM").click();
    const fire = (type: string, data: object) =>
      document
        .querySelector(".files-page")!
        .dispatchEvent(Object.assign(new document.defaultView!.Event(type, { bubbles: true, cancelable: true }), data));
    const csv = new File(["a,b\n1,2\n"], "dropped.csv", { type: "text/csv" });
    let listed = false;
    const folder = {
      isFile: false,
      isDirectory: true,
      name: "notes",
      createReader: () => ({
        readEntries: (ok: (entries: object[]) => void) => {
          ok(
            listed
              ? []
              : [
                  {
                    isFile: true,
                    isDirectory: false,
                    name: "a.md",
                    file: (put: (f: File) => void) => put(new File(["# a"], "a.md")),
                  },
                ],
          );
          listed = true;
        },
      }),
    };
    fire("drop", {
      dataTransfer: {
        types: ["Files"],
        items: [
          { kind: "file", getAsFile: () => csv, webkitGetAsEntry: () => ({ isFile: true, isDirectory: false }) },
          { kind: "file", getAsFile: () => null, webkitGetAsEntry: () => folder },
        ],
        files: [csv],
      },
    });
    await settle(() => tiles().length === 4 && !document.querySelector(".file-tile.uploading"));
    assert.deepEqual(uploaded, ["dropped.csv", "notes.zip"]);
    assert.match(document.querySelector(".files-page [aria-live]")!.textContent!, /Added 2 files\./);
    fire("paste", { clipboardData: { files: [new File(["png"], "shot.png", { type: "image/png" })] } });
    await settle(() => tiles().length === 5 && !document.querySelector(".file-tile.uploading"));
    assert.deepEqual(uploaded, ["dropped.csv", "notes.zip", "shot.png"]);
    assert.equal(tiles()[0], "shot.png, Added, 2 KB");
  } finally {
    h.releaseRemoteSplit();
    h.releaseSessions();
    await booted;
    await h.close();
  }
});
