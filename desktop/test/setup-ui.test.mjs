import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";

async function setupPage(url) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  const dom = new JSDOM(await readFile(new URL("../setup.html", import.meta.url), "utf8"), {
    runScripts: "dangerously",
    virtualConsole,
  });
  const calls = [];
  dom.window.qm = {
    onLoginStatus() {},
    currentInstance: async () => ({ url, status: "" }),
    connect: async (value) => (calls.push(["connect", value]), { ok: true }),
    continue: async () => (calls.push(["continue"]), { ok: true }),
  };
  const script = dom.window.document.createElement("script");
  script.textContent = await readFile(new URL("../setup.js", import.meta.url), "utf8");
  dom.window.document.body.append(script);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const submit = async () => {
    dom.window.document.querySelector("form").requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { document: dom.window.document, calls, submit, errors };
}

test("a known workspace signs in with one Continue and asks for no address or email", async () => {
  const { document, calls, submit, errors } = await setupPage("https://qm.example.com/");
  assert.equal(document.querySelector("#workspace").hidden, true);
  assert.equal(document.querySelector('input[type="email"], input[type="password"]'), null);
  assert.match(document.querySelector("#url-help").textContent, /qm\.example\.com/);
  await submit();
  assert.deepEqual(calls, [["continue"]]);
  document.querySelector("#other").click();
  assert.equal(document.querySelector("#workspace").hidden, false);
  document.querySelector("#url").value = "https://self.example.com";
  await submit();
  assert.deepEqual(calls.at(-1), ["connect", "https://self.example.com"]);
  assert.deepEqual(errors, []);
});

test("without a known workspace the address is asked for", async () => {
  const { document, calls, submit } = await setupPage("");
  assert.equal(document.querySelector("#workspace").hidden, false);
  assert.equal(document.querySelector("#other").hidden, true);
  document.querySelector("#url").value = "https://qm.example.com";
  await submit();
  assert.deepEqual(calls, [["connect", "https://qm.example.com"]]);
});
