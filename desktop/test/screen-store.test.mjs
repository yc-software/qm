import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openScreenStore } from "../screen-store.mjs";

test("screen store indexes, searches, deduplicates, syncs, deletes, and prunes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "qm-screen-store-"));
  try {
    const store = openScreenStore(dir);
    const shot1 = path.join(dir, "1.jpg");
    const shot2 = path.join(dir, "2.jpg");
    writeFileSync(shot1, "img1");
    writeFileSync(shot2, "img2");

    const id1 = store.insert({
      capturedAt: 1000,
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      windowTitle: "Linear — LAB-729",
      browserUrl: "https://linear.app/ycm/issue/LAB-729",
      textContent: "Screenpipe architecture notes and SQLite FTS5 indexing",
      source: "a11y",
      jpegPath: shot1,
      contentHash: "h1",
    });
    assert.ok(id1);
    assert.equal(
      store.insert({
        capturedAt: 1000,
        appName: "Google Chrome",
        textContent: "duplicate",
        contentHash: "h1",
      }),
      null,
    );

    const id2 = store.insert({
      capturedAt: 5000,
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      windowTitle: "zsh",
      textContent: "cargo test --workspace",
      source: "ocr",
      jpegPath: shot2,
      contentHash: "h2",
    });
    assert.ok(id2);

    const hits = store.search({ query: "SQLite FTS5" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, id1);

    const appHits = store.timeline({ app: "ghostty" });
    assert.equal(appHits.length, 1);
    assert.equal(appHits[0].id, id2);

    assert.equal(store.unsynced(10).length, 2);
    assert.equal(store.markSynced([id1], 6000), 1);
    assert.deepEqual(
      store.unsynced(10).map((r) => r.id),
      [id2],
    );

    assert.equal(store.deleteSince(4000), 1);
    assert.equal(existsSync(shot2), false);
    assert.equal(existsSync(shot1), true);

    const pruned = store.prune({ maxTextAgeMs: 10_000, maxImageAgeMs: 500, now: 2000 });
    assert.equal(pruned.prunedImages, 1);
    assert.equal(pruned.deletedFrames, 0);
    assert.equal(existsSync(shot1), false);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
