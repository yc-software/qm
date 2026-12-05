import assert from "node:assert/strict";
import { test } from "node:test";
import { createInboxFixture, until } from "./inbox-composer-fixture.ts";

test("file preview escapes CSV cells, preserves truncation warnings, copies raw text and restores focus", async () => {
  const { dom, vite, host, close } = await createInboxFixture();
  try {
    const text = `${Array.from({ length: 101 }, (_, i) => `column${i}`).join(",")}\n"<script>bad()</script>","quoted, comma"\n"unterminated`;
    globalThis.fetch = async () => new Response(text);
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string) => {
          copied = value;
        },
      },
    });
    dom.window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    dom.window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new dom.window.Event("close"));
    };
    const opener = document.createElement("button");
    host.append(opener);
    opener.focus();
    const { openFileViewer } = await vite.ssrLoadModule("/src/file-viewer.ts");
    openFileViewer([{ name: "export.csv", href: "/api/files/export/content" }]);
    await until(() => Boolean(document.querySelector(".file-viewer-table")));
    const dialog = document.querySelector("dialog")!;
    assert.match(dialog.textContent!, /limited to 1,000 rows and 100 columns/);
    assert.match(dialog.textContent!, /CSV formatting errors/);
    assert.equal(dialog.querySelector("tr")!.children.length, 100);
    assert.equal(dialog.querySelectorAll("script").length, 0);
    assert.match(dialog.textContent!, /<script>bad\(\)<\/script>/);
    assert.match(dialog.textContent!, /quoted, comma/);
    assert.equal(dialog.querySelector("a")!.download, "export.csv");
    assert.doesNotMatch(dialog.textContent!, /Open raw|Source/);
    dialog.querySelector<HTMLButtonElement>('[aria-label="Copy text"]')!.click();
    await until(() => copied === text);
    dialog.querySelector<HTMLButtonElement>('[aria-label="Close preview"]')!.click();
    assert.equal(document.querySelector("dialog"), null);
    assert.equal(document.activeElement, opener);
  } finally {
    await close();
  }
});

test("HTML files render in a sandboxed frame instead of showing their source", async () => {
  const { dom, vite, close } = await createInboxFixture();
  try {
    globalThis.fetch = async () => assert.fail("the frame loads the file itself");
    dom.window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    const { openFileViewer } = await vite.ssrLoadModule("/src/file-viewer.ts");
    openFileViewer([{ name: "report.html", href: "/api/files/report/content", mimetype: "text/html" }]);
    const frame = document.querySelector<HTMLIFrameElement>("dialog iframe.file-viewer-frame")!;
    assert.equal(frame.getAttribute("src"), "/api/files/report/content");
    assert.doesNotMatch(frame.getAttribute("sandbox")!, /allow-same-origin/);
    assert.equal(document.querySelector(".cm-editor"), null);
  } finally {
    await close();
  }
});
