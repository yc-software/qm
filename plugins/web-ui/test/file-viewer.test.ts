import assert from "node:assert/strict";
import { test } from "node:test";
import { createInboxFixture } from "./inbox-composer-fixture.ts";
import { until } from "./until.ts";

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

test("a large CSV opens as a bounded read-only preview, and loading it in full brings Edit back", async () => {
  const { dom, vite, close } = await createInboxFixture();
  try {
    const row = "nïave,row\n";
    const ranges: string[] = [];
    let pulls = 0;
    let cancelled = false;
    globalThis.fetch = async (_input, init) => {
      ranges.push(`${new Headers(init?.headers).get("range")} ${init?.cache}`);
      const body = new ReadableStream<Uint8Array>({
        pull: (stream) => (++pulls > 48 ? stream.close() : stream.enqueue(new TextEncoder().encode(row.repeat(6000)))),
        cancel: () => void (cancelled = true),
      });
      return new Response(body, { headers: { etag: '"v1"', "x-file-editable": "1" } });
    };
    dom.window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    const { openFileViewer } = await vite.ssrLoadModule("/src/file-viewer.ts");
    const save = async (): Promise<string> => assert.fail("a preview is never saved");
    openFileViewer([{ name: "export.csv", href: "/api/files/export/content", save }]);
    await until(() => Boolean(document.querySelector(".file-viewer-text")));
    const dialog = document.querySelector("dialog")!;
    const shown = dialog.querySelector(".file-viewer-text")!.textContent!;
    assert.deepEqual([ranges, cancelled, pulls < 40], [["bytes=0-2097151 no-store"], true, true]);
    pulls = 0;
    assert.equal(shown, `${row.repeat(Math.floor((2 * 1024 * 1024) / 11))}n`);
    assert.match(dialog.querySelector('[role="status"]')!.textContent!, /Preview only: showing the first 2 MB/);
    assert.equal(dialog.querySelector('[aria-label="Edit"], .file-viewer-table'), null);
    assert.equal(dialog.querySelector("a")!.download, "export.csv");
    dialog.querySelector<HTMLButtonElement>('[role="status"] button')!.click();
    await until(() => Boolean(dialog.querySelector('[aria-label="Edit"]')));
    assert.deepEqual(ranges, ["bytes=0-2097151 no-store", "null default"]);
    assert.equal(dialog.querySelector(".file-viewer-text")!.textContent, row.repeat(48 * 6000));
  } finally {
    await close();
  }
});

test("an editable text file saves its edit with the byte order mark and line endings it had", async () => {
  const { dom, vite, close } = await createInboxFixture();
  try {
    const bodies: Record<string, BodyInit> = {
      plan: "\ufeffa,1\r\n",
      latin: new Uint8Array([0x63, 0xe9]),
      utf16: new Uint8Array([0x41, 0x00, 0x42, 0x00, 0x0a, 0x00]),
    };
    globalThis.fetch = async (input) => {
      const id = String(input).split("/").at(-2)!;
      const headers = {
        etag: '"v1"',
        ...(id === "fixed" ? {} : { "x-file-editable": "1" }),
        ...(id === "iso" ? { "content-type": 'text/csv; format="text;charset=utf-8"; charset=iso-8859-1' } : {}),
      };
      return new Response(bodies[id] ?? "a,1", { headers });
    };
    dom.window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    Object.assign(globalThis, { MutationObserver: dom.window.MutationObserver });
    Object.assign(dom.window, {
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      confirm: () => ++asked !== 2,
    });
    let asked = 0;
    const saved: string[][] = [];
    let finish = (): void => undefined;
    let calls = 0;
    const { ApiError } = await vite.ssrLoadModule("/src/core-fetch.ts");
    const save = async (text: string, etag: string) => {
      if (++calls === 1) throw new ApiError("changed", 412);
      await new Promise<void>((done) => (finish = done));
      return `"v${saved.push([text, etag]) + 1}"`;
    };
    const { openFileViewer } = await vite.ssrLoadModule("/src/file-viewer.ts");
    const { EditorView } = await vite.ssrLoadModule("@codemirror/view");
    openFileViewer([
      { name: "plan.csv", href: "/api/files/plan/content", save },
      { name: "latin.csv", href: "/api/files/latin/content", save },
      { name: "iso.csv", href: "/api/files/iso/content", save },
      { name: "utf16.csv", href: "/api/files/utf16/content", save },
      { name: "fixed.csv", href: "/api/files/fixed/content", save },
    ]);
    const dialog = document.querySelector("dialog")!;
    const button = (label: string) =>
      [...dialog.querySelectorAll("button")].find((b) => b.ariaLabel === label || b.textContent!.trim() === label);
    const editAndSave = async () => {
      await until(() => Boolean(button("Edit")));
      button("Edit")!.click();
      await until(() => Boolean(dialog.querySelector(".cm-editor")));
      assert.equal(button("Save")!.disabled, true);
      const editor = EditorView.findFromDOM(dialog.querySelector(".cm-editor")!)!;
      const change = { from: editor.state.doc.length, insert: "b,2\r\n" };
      editor.dispatch({ changes: change });
      await until(() => !button("Save")!.disabled);
      editor.dispatch({ changes: { from: change.from, to: editor.state.doc.length } });
      await until(() => button("Save")!.disabled);
      editor.dispatch({ changes: change });
      await until(() => !button("Save")!.disabled);
      button("Save")!.click();
    };
    await editAndSave();
    await until(() => Boolean(dialog.querySelector('[role="alert"]')));
    dialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "s", ctrlKey: true }));
    assert.deepEqual([calls, button("Save")!.disabled], [1, true]);
    button("Cancel")!.click();
    await editAndSave();
    const editor = EditorView.findFromDOM(dialog.querySelector(".cm-editor")!)!;
    editor.dispatch({ changes: { from: editor.state.doc.length - 4, to: editor.state.doc.length } });
    dialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight" }));
    assert.deepEqual([dialog.getAttribute("aria-label"), asked, button("Next")], ["plan.csv", 1, undefined]);
    finish();
    await until(() => asked === 2);
    editor.dispatch({ changes: { from: editor.state.doc.length, insert: "b,2\r\n" } });
    await until(() => button("Save")!.disabled);
    dialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight" }));
    for (const name of ["latin.csv", "iso.csv", "utf16.csv", "fixed.csv"]) {
      await until(() => dialog.getAttribute("aria-label") === name && Boolean(dialog.querySelector("td")));
      assert.deepEqual([saved, asked], [[["\ufeffa,1\r\nb,2\r\n", '"v1"']], 2]);
      assert.equal(button("Edit"), undefined);
      if (name !== "fixed.csv") button("Next")!.click();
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
    const { saveFileText } = await vite.ssrLoadModule("/src/file-upload.ts");
    const { ApiError } = await vite.ssrLoadModule("/src/core-fetch.ts");
    const { SIGNIN_REQUIRED_EVENT } = await vite.ssrLoadModule("/src/signin-return.ts");
    let redirected = "";
    let signinRequired = 0;
    const prevWindow = globalThis.window;
    const fakeWin = Object.assign(new EventTarget(), {
      location: { origin: "https://qm.test", href: "https://qm.test/files", assign: (u: string) => (redirected = u) },
    });
    fakeWin.addEventListener(SIGNIN_REQUIRED_EVENT, () => signinRequired++);
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: fakeWin });
    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ loginUrl: "/login", message: "sign in" }), { status: 401 });
      await assert.rejects(
        saveFileText("f1", "draft", '"v1"'),
        (err: unknown) => err instanceof ApiError && (err as { status?: number }).status === 401,
      );
      assert.deepEqual([redirected, signinRequired], ["", 0]);
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: prevWindow });
    }
    globalThis.fetch = async () => new Response("<html>login</html>", { status: 200 });
    await assert.rejects(saveFileText("f1", "draft", '"v1"'), (err: unknown) => err instanceof ApiError);
    globalThis.fetch = async () => new Response(JSON.stringify({ file: { id: "f1", etag: '"v2"' } }), { status: 200 });
    assert.equal((await saveFileText("f1", "draft", '"v1"')).etag, '"v2"');
  } finally {
    await close();
  }
});
