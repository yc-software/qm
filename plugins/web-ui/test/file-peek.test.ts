import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { sheetPeek } from "../src/file-peek.ts";

globalThis.DOMParser = new JSDOM().window.DOMParser;

test("a sheet peeks at what the file says, not its markup", async () => {
  const prose = await sheetPeek(
    "markdown",
    "---\ntitle: x\n---\n# Launch **plan**\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- ship [it](https://x.test)\n",
  );
  assert.deepEqual([prose.title, ...prose.lines], ["Launch plan", "a b", "1 2", "ship it"]);
  const page = await sheetPeek(
    "html",
    "<head><title>t</title><style>p{}</style></head><h1>Hello</h1><p>Body &amp; soul &lt;3</p><script>x()</script>",
  );
  assert.deepEqual([page.title, ...page.lines], ["Hello", "Body & soul <3"]);
  const table = await sheetPeek("csv", 'name,note,n,extra\r\n"Acme, Inc","said ""hi""\nagain",3,x\n');
  assert.deepEqual(table.cells, [
    ["name", "note", "n"],
    ["Acme, Inc", 'said "hi"\nagain', "3"],
  ]);
  assert.deepEqual((await sheetPeek("tsv", "a\tb\n1\t2\n")).cells, [
    ["a", "b"],
    ["1", "2"],
  ]);
  assert.deepEqual((await sheetPeek("text", "\n\nimport os\n\n\n\nprint(1)\n")).lines.slice(0, 3), [
    "import os",
    "",
    "print(1)",
  ]);
});
