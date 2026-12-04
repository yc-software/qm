import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const files: Record<string, { name: string; mimetype: string }> = {
  f1: { name: "notes.md", mimetype: "text/markdown" },
  f2: { name: "archive.zip", mimetype: "application/zip" },
};
const { vite, close } = await browserEnv({
  fetch: async (input) => {
    const [id, content] = new URL(String(input), "http://localhost").pathname.split("/").slice(3);
    return content ? new Response("# Notes") : Response.json({ id, ...files[id!] });
  },
});
after(close);

const copied: string[] = [];
Object.assign(navigator, {
  clipboard: {
    writeText: async (text: string) => void copied.push(text),
    write: async ([item]: Array<{ text: Promise<Blob> }>) => void copied.push(await (await item!.text).text()),
  },
});
class ClipboardItem {
  text: Promise<Blob>;
  constructor(items: Record<string, Promise<Blob>>) {
    this.text = items["text/plain"]!;
  }
}
Object.assign(globalThis, { ClipboardItem });

const { watchFileLinkHovers } = await vite.ssrLoadModule("/src/file-link-actions.ts");
watchFileLinkHovers();
document.body.innerHTML = `<a id="f1" href="/files?file=f1">notes</a><a id="f2" href="/files?file=f2">archive</a>`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hover = async (id: string) => {
  document.getElementById(id)!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  await wait(300);
  return document.querySelector(".file-link-actions")!;
};
const labels = (bar: Element) => [...bar.querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label"));

test("hovering a text file link offers view, copy contents and a named download", async () => {
  const bar = await hover("f1");
  assert.deepEqual(labels(bar), ["View", "Copy contents", "Download"]);
  assert.equal(bar.querySelector("a")!.getAttribute("download"), "notes.md");
  bar.querySelector<HTMLButtonElement>('[aria-label="Copy contents"]')!.click();
  await wait(20);
  assert.deepEqual(copied, ["# Notes"]);
});

test("a binary file copies its link, and the actions leave with the pointer", async () => {
  const link = document.getElementById("f2")!;
  const bar = await hover("f2");
  assert.equal(link.hasAttribute("data-file-link-anchor"), true);
  bar.querySelector<HTMLButtonElement>('[aria-label="Copy link"]')!.click();
  await wait(20);
  assert.equal(copied.at(-1), "http://localhost/files?file=f2");
  link.dispatchEvent(
    new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body }),
  );
  await wait(200);
  assert.equal(link.hasAttribute("data-file-link-anchor"), false);
});
