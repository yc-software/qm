import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fileFacet,
  fileListNeedsAllPages,
  fileLook,
  fileMatches,
  sheetPeek,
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
      ["This week", 1],
      ["November", 1],
      ["March 2025", 1],
    ],
  );
});

test("a sheet peeks at what the file says, not its markup", () => {
  const prose = sheetPeek(
    "prose",
    "notes.md",
    "# Launch **plan**\n\n| a | b |\n|---|---|\n- ship [it](https://x.test)\n",
  );
  assert.deepEqual([prose.title, ...prose.lines], ["Launch plan", "a b", "ship it"]);
  const page = sheetPeek("prose", "page.html", "<head><title>t</title></head><h1>Hello</h1><p>Body &amp; soul</p>");
  assert.deepEqual([page.title, ...page.lines], ["Hello", "Body & soul"]);
  const table = sheetPeek("table", "export.csv", 'name,note,n,extra\n"Acme, Inc","said ""hi""",3,x\n');
  assert.deepEqual(table.cells, [
    ["name", "note", "n"],
    ["Acme, Inc", 'said "hi"', "3"],
  ]);
  assert.deepEqual(sheetPeek("code", "a.py", "\n\nimport os\n\n\n\nprint(1)\n").lines.slice(0, 3), [
    "import os",
    "",
    "print(1)",
  ]);
});
