import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { testViteServer } from "./vite-server.ts";

test("emoji completion converts names and accepts suggestions without sending", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of [
    "window",
    "document",
    "HTMLElement",
    "HTMLTextAreaElement",
    "Element",
    "Node",
    "InputEvent",
  ] as const) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  }
  const server = await testViteServer();
  try {
    const { html, render } = await server.ssrLoadModule("lit");
    const { emojiCompletion } = await server.ssrLoadModule("/src/emoji-completion.ts");
    const root = dom.window.document.querySelector("#root")!;
    let draft = "";
    let sends = 0;
    let arrive!: (names: string[]) => void;
    const mount = () => {
      const catalog = new Promise<string[]>((resolve) => (arrive = resolve));
      render(null, root);
      render(
        html`<textarea
          ${emojiCompletion(draft, undefined, async () =>
            (await catalog).map((n) => ({ n, c: "", a: [], g: "Custom", url: `https://emoji.test/${n}` })),
          )}
          @input=${(e: Event) => {
            draft = (e.target as HTMLTextAreaElement).value;
          }}
          @keydown=${(e: KeyboardEvent) => {
            if (e.key === "Enter") sends++;
          }}
        ></textarea>`,
        root,
      );
      input = root.querySelector("textarea")!;
    };
    const arrived = async (names: string[]) => {
      arrive(names);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    let input!: HTMLTextAreaElement | HTMLInputElement;
    mount();
    const type = (value: string, caret = value.length, isComposing = false) => {
      input.value = value;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, inputType: "insertText", isComposing }));
    };
    const key = (key: string, held: KeyboardEventInit = {}) =>
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...held }));
    for (const shortcode of [":sweat-smile:", ":sweat_smile:", ":thumbsup:", ":+1:"]) {
      type(shortcode);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(draft, shortcode.includes("sweat") ? "😅" : "👍");
    }
    type("hello :sweat-smile: world", 19);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(draft, "hello 😅 world");
    assert.equal(input.selectionStart, "hello 😅".length);
    type(":sweat_sm");
    assert.ok(root.querySelector('[role="listbox"]'));
    key("Enter");
    assert.equal(draft, "😅");
    assert.equal(sends, 0);
    assert.equal(root.querySelector('[role="listbox"]'), null);
    type("use :pg");
    assert.equal(root.querySelector('[role="option"] img'), null);
    await arrived(["pg"]);
    assert.equal(root.querySelector('[role="option"] img')!.getAttribute("src"), "https://emoji.test/pg");
    key("Meta", { metaKey: true });
    key("Shift", { metaKey: true, shiftKey: true });
    assert.ok(root.querySelector('[role="listbox"]'));
    key("Enter");
    assert.deepEqual([draft, sends], ["use :pg: ", 0]);
    mount();
    type("hi :zzqq");
    input.setSelectionRange(2, 2);
    await arrived(["zzqq"]);
    assert.equal(root.querySelector('[role="listbox"]'), null);
    mount();
    type(":");
    key("ArrowDown");
    const held = root.querySelector('[aria-selected="true"]')!.textContent;
    await arrived([]);
    assert.equal(root.querySelector('[aria-selected="true"]')!.textContent, held);
    key("Enter");
    assert.deepEqual([String(draft).includes(":"), sends], [false, 0]);
    mount();
    type(":sm");
    for (let step = 0; step < 7; step++) key("ArrowDown");
    await arrived(["sm"]);
    assert.equal(root.querySelector('[role="option"] img'), null);
    type(":sweat");
    key("a", { metaKey: true });
    assert.equal(root.querySelector('[role="listbox"]'), null);
    type(":sweat");
    key("ArrowDown");
    assert.ok(root.querySelector('[aria-selected="true"]')!.textContent!.includes("sweat"));
    key("Tab");
    assert.ok(!String(draft).includes(":"));
    type(":smile");
    key("Escape");
    assert.equal(draft, ":smile");
    assert.equal(root.querySelector('[role="listbox"]'), null);
    type(":sweat_smile:", 13, true);
    assert.equal(draft, ":sweat_smile:");
    type("hi :");
    assert.ok(root.querySelector('[role="listbox"]'));
    key("Enter");
    assert.equal(input.value, "hi :");
    assert.equal(sends, 1);
    assert.equal(root.querySelector('[role="listbox"]'), null);
    for (const value of [":unknown:", "https://example.com/:smile:", "`code:smile:", "12:30"]) {
      type(value);
      assert.equal(draft, value);
      assert.equal(root.querySelector('[role="listbox"]'), null);
    }
    type(":smile");
    input.value = "";
    key("Enter");
    assert.equal(input.value, "");
    assert.equal(root.querySelector('[role="listbox"]'), null);
    type("hello :smile");
    input.setSelectionRange(0, input.value.length);
    key("Enter");
    assert.equal(input.value, "hello :smile");
    assert.equal(root.querySelector('[role="listbox"]'), null);
    type(":sweat-sm");
    root.querySelector<HTMLButtonElement>('[role="option"]')!.click();
    assert.equal(draft, "😅");
    type("go :zap:");
    key("Enter");
    assert.deepEqual([draft, sends], ["go ⚡", 4]);
    type(":smile");
    render(null, root);
    assert.equal(root.querySelector('[role="listbox"]'), null);
    const { renameField } = await server.ssrLoadModule("/src/rename-field.ts");
    let commits = 0;
    const rename = { label: "Rename", value: "", commit: () => commits++, cancel: () => commits++ };
    render(renameField({ ...rename, input: (value: string) => (draft = value) }), root);
    input = root.querySelector("input")!;
    type("post quantum :zap:");
    key("Enter");
    assert.deepEqual([draft, commits], ["post quantum ⚡", 1]);
    type(":zap");
    key("Escape");
    assert.deepEqual([root.querySelector('[role="listbox"]'), commits], [null, 1]);
    type(":zap");
    key("Enter");
    assert.deepEqual([draft, commits], ["⚡", 1]);
    key("Enter");
    assert.equal(commits, 2);
  } finally {
    await server.close();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
