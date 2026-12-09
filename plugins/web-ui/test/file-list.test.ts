import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fileFacet,
  fileListNeedsAllPages,
  fileLook,
  fileMatches,
  shelveFiles,
  type FileRow,
} from "../src/file-list.ts";

const row = (name: string, mimetype: string, source: FileRow["source"] = "added"): FileRow => ({
  id: name,
  name,
  mimetype,
  sizeBytes: 1,
  direction: source === "made" ? "out" : "in",
  createdAt: 0,
  updatedAt: 0,
  openable: true,
  source,
});

test("any search, kind or origin filter loads every page; the plain newest-first list does not", () => {
  assert.equal(fileListNeedsAllPages({ query: "report", facet: null, source: null }), true);
  assert.equal(fileListNeedsAllPages({ query: "", facet: "image", source: null }), true);
  assert.equal(fileListNeedsAllPages({ query: "", facet: null, source: "shared" }), true);
  assert.equal(fileListNeedsAllPages({ query: " ", facet: null, source: null }), false);
});

test("files are sorted into the kinds the filter chips offer", () => {
  const facet = (name: string, mimetype = "application/octet-stream") => fileFacet(fileLook(name, mimetype));
  assert.equal(facet("photo.jpg", "image/jpeg"), "image");
  assert.equal(facet("logo.svg", "image/svg+xml"), "image");
  assert.equal(facet("clip.mp4", "video/mp4"), "media");
  assert.equal(facet("memo.mp3", "audio/mpeg"), "media");
  assert.equal(facet("notes.md", "text/markdown"), "document");
  assert.equal(facet("deck.pdf", "application/pdf"), "document");
  assert.equal(facet("deck.pptx"), "document");
  assert.equal(facet("export.csv", "text/csv"), "data");
  assert.equal(facet("budget.xlsx"), "data");
  assert.equal(facet("app.ts", "text/plain"), "code");
  assert.equal(facet("bundle.zip", "application/zip"), "other");
});

test("search matches every word against the name, type and project, within the chosen chips", () => {
  const made = row("Q3 board deck.pdf", "application/pdf", "made");
  const all = { query: "", facet: null, source: null };
  assert.equal(fileMatches(made, { ...all, query: "DECK q3" }, ""), true);
  assert.equal(fileMatches(made, { ...all, query: "deck growth" }, "Growth team"), true);
  assert.equal(fileMatches(made, { ...all, query: "deck growth" }, ""), false);
  assert.equal(fileMatches(made, { ...all, facet: "image" }, ""), false);
  assert.equal(fileMatches(made, { ...all, facet: "document", source: "made" }, ""), true);
  assert.equal(fileMatches(made, { ...all, source: "shared" }, ""), false);
});

test("files are shelved by when they arrived, newest shelf first", () => {
  const now = new Date(2026, 11, 5, 15).getTime();
  const at = (...date: [number, number, number, number?]) => ({ createdAt: new Date(...date).getTime() });
  const shelves = shelveFiles([at(2026, 11, 5, 9), at(2026, 11, 2), at(2026, 10, 20), at(2025, 2, 3)], now);
  assert.deepEqual(
    shelves.map(([label, files]) => [label, files.length]),
    [
      ["Today", 1],
      ["Previous 7 days", 1],
      ["Previous 30 days", 1],
      ["March 2025", 1],
    ],
  );
});
