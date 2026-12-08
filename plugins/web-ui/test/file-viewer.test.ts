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
    dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    await until(() => !document.querySelector("dialog"));
    assert.equal(document.activeElement, opener);
  } finally {
    await close();
  }
});

test("an editable text file saves the edited text and shows it; other files offer no edit", async () => {
  const { dom, vite, close } = await createInboxFixture();
  try {
    const bodies: Record<string, BodyInit> = { cut: new Uint8Array([0xf0, 0x9f, 0x92]), dos: "a,1\r\n" };
    globalThis.fetch = async (input) =>
      new Response(bodies[String(input).split("/").at(-2)!] ?? "old,1", { headers: { etag: '"v1"' } });
    dom.window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    const saved: string[][] = [];
    const save = async (text: string, etag: string) => `"v${saved.push([text, etag]) + 1}"`;
    const { openFileViewer } = await vite.ssrLoadModule("/src/file-viewer.ts");
    openFileViewer([
      { name: "plan.csv", href: "/api/files/plan/content", save },
      { name: "cut.csv", href: "/api/files/cut/content", save },
      { name: "dos.csv", href: "/api/files/dos/content", save },
      { name: "fixed.csv", href: "/api/files/fixed/content" },
    ]);
    const dialog = document.querySelector("dialog")!;
    const button = (label: string) =>
      [...dialog.querySelectorAll("button")].find((b) => b.ariaLabel === label || b.textContent!.trim() === label);
    await until(() => Boolean(button("Edit")));
    button("Edit")!.click();
    await until(() => Boolean(dialog.querySelector("textarea")));
    assert.equal(button("Save")!.disabled, true);
    const area = dialog.querySelector("textarea")!;
    area.value = "new,2";
    area.dispatchEvent(new dom.window.Event("input"));
    button("Save")!.click();
    await until(() => dialog.querySelector("td")?.textContent === "new");
    assert.deepEqual(saved, [["new,2", '"v1"']]);
    for (const name of ["cut.csv", "dos.csv", "fixed.csv"]) {
      button("Next")!.click();
      await until(() => dialog.getAttribute("aria-label") === name && Boolean(dialog.querySelector("td")));
      assert.equal(button("Edit"), undefined);
    }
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
