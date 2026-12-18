import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";
import { settle } from "./deep-link-boot-fixture.ts";

const doc = { id: "doc1", name: "housing index.md", mimetype: "text/markdown", sizeBytes: 15, openable: true };

async function openFilePage(path: string) {
  const requests: string[] = [];
  const env = await browserEnv({
    dom: { url: `http://localhost${path}` },
    fetch: async (input) => {
      const url = new URL(String(input), "http://localhost").pathname;
      requests.push(url);
      if (url === "/api/files/doc1") return Response.json(doc);
      if (url.startsWith("/api/files/doc1/content")) return new Response("# Housing index");
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  env.dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  env.vite.moduleGraph.invalidateAll();
  await env.vite.ssrLoadModule("/src/file-page.ts");
  return { ...env, requests, document: env.dom.window.document };
}

for (const path of ["/files/doc1", "/files?file=doc1"])
  test(`${path} opens just that file, rendered, and fetches nothing else`, async () => {
    const page = await openFilePage(path);
    try {
      const shown = () =>
        page.document.querySelector<HTMLElement & { content?: string }>(".file-viewer qm-markdown")?.content;
      await settle(() => Boolean(shown()));
      assert.equal(shown(), "# Housing index");
      assert.equal(page.document.querySelector(".file-viewer .mv-title strong")?.textContent, "housing index.md");
      assert.deepEqual(page.requests, ["/api/files/doc1", "/api/files/doc1/content/housing%20index.md"]);
    } finally {
      await page.close();
    }
  });

test("a file that doesn't exist says so, with a way into the app", async () => {
  const page = await openFilePage("/files/gone");
  try {
    await settle(() => Boolean(page.document.querySelector(".empty-state")));
    assert.match(page.document.querySelector(".empty-state")!.textContent!, /doesn't exist or you can't open it/);
    assert.equal(page.document.querySelector<HTMLAnchorElement>(".topbar-actions a")?.pathname, "/files");
  } finally {
    await page.close();
  }
});
