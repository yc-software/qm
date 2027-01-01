import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const { vite, close } = await browserEnv();
after(close);

test("search highlighting marks every match, case-insensitively, beside characters that lowercase longer", async () => {
  const { render } = await vite.ssrLoadModule("lit");
  const { markTerms } = await vite.ssrLoadModule("/src/text-search.ts");
  const host = document.createElement("div");
  const marks = (text: string, terms: string[]) => {
    render(markTerms(text, terms), host);
    return [...host.querySelectorAll("mark")].map((mark) => mark.textContent);
  };
  assert.deepEqual(marks("Deploy the app, then redeploy", ["deploy"]), ["Deploy", "deploy"]);
  assert.deepEqual(marks("Search redesign", ["sea", "search"]), ["Search"]);
  assert.deepEqual(marks("İstanbul deploy notes", ["deploy", "notes"]), ["deploy", "notes"]);
  assert.equal(host.textContent, "İstanbul deploy notes");
});
