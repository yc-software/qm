import { item } from "./item-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";

test("Slack message bubbles render Slack mrkdwn as Markdown", async () => {
  const lines = "can you switch to fable here?\nsecond line";
  const h = await harness({
    path: "/s/sess-deep",
    session: { ...SESSION, type: "dm", createdAt: 1, surface: "slack", canContinue: false },
    items: [
      item("UserMessage", { seq: 1, createdAt: 1, text: lines }),
      item("UserMessage", { seq: 2, createdAt: 2, text: "see <https://example.com/x?y=1&amp;z=2> ok" }),
      item("UserMessage", { seq: 4, createdAt: 4, text: "# 1. _it_ ~st~ a_b_c" }),
      item("UserMessage", {
        seq: 5,
        createdAt: 5,
        text: "devboxes (we do similar for t3), [see] $$x$$ <https://x.test|a [b] $$c$$>",
      }),
      item("UserMessage", {
        seq: 3,
        createdAt: 3,
        text: "&gt; *Our plan:* ship it <@U1|ada>, `*code*` and 2*3*4 stay",
      }),
      item("AgentMessage", {
        seq: 6,
        createdAt: 6,
        text: "In <#C1|eng>: <https://x.test/doc|the doc>, not `<https://x.test|y>`.",
      }),
    ],
  });
  try {
    await h.boot();
    let quote: Element | null = null;
    for (let i = 0; i < 300 && !quote; i++) {
      quote = document.querySelector(".slack-wire-text blockquote");
      if (!quote) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const paragraphs = [...document.querySelectorAll(".slack-wire-text > qm-markdown p")];
    assert.equal(paragraphs[0]?.textContent, lines);
    assert.equal(paragraphs[1]?.textContent, "see https://example.com/x?y=1&z=2 ok");
    assert.equal(paragraphs[1]?.querySelector("a")?.getAttribute("href"), "https://example.com/x?y=1&z=2");
    assert.equal(quote?.querySelector("strong")?.textContent, "Our plan:");
    assert.equal(quote?.querySelector(".slack-mention")?.textContent, "@ada");
    assert.equal(quote?.querySelector("code")?.textContent, "*code*");
    assert.ok(quote?.textContent?.includes("2*3*4 stay"));
    assert.equal(paragraphs[2]?.innerHTML, "# 1. <em>it</em> <del>st</del> a_b_c");
    assert.equal(paragraphs[3]?.textContent, "devboxes (we do similar for t3), [see] $$x$$ a [b] $$c$$");
    assert.equal(paragraphs[3]?.querySelector("a")?.textContent, "a [b] $$c$$");
    assert.equal(paragraphs[3]?.querySelector(".katex, .math-pending"), null);
    const posted = document.querySelector(".assistant-row qm-markdown p");
    assert.equal(posted?.textContent, "In #eng: the doc, not <https://x.test|y>.");
    assert.equal(posted?.querySelector("a")?.getAttribute("href"), "https://x.test/doc");
  } finally {
    await h.close();
  }
});
