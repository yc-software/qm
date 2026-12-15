import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";

test("confetti celebrates only the highest supported effort and respects reduced motion", async () => {
  const { dom, vite, close } = await browserEnv({
    html: '<button><span class="effort-peak">Extra high</span></button>',
  });
  let reducedMotion = false;
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: reducedMotion }) });
  const completions: Array<() => void> = [];
  Object.defineProperty(dom.window.HTMLElement.prototype, "animate", {
    value: () => ({ finished: new Promise<void>((resolve) => completions.push(resolve)) }),
  });
  const button = dom.window.document.querySelector("button")!;
  const label = button.querySelector("span")!;
  label.getBoundingClientRect = () => ({ left: 100, top: 100, width: 60, height: 20 }) as DOMRect;
  try {
    const { burstEffortConfetti } = await vite.ssrLoadModule("/src/effort-confetti.ts");
    let selectedLevel = "xhigh";
    button.addEventListener("click", (event) => burstEffortConfetti(event, selectedLevel));
    const finishBurst = async (): Promise<void> => {
      completions.splice(0).forEach((complete) => complete());
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(dom.window.document.querySelector(".effort-confetti"), null);
    };
    for (const level of ["high", "auto", "ultracode"]) {
      selectedLevel = level;
      button.click();
      assert.equal(
        dom.window.document.querySelectorAll(".effort-confetti > span").length,
        level === "ultracode" ? 14 : 0,
      );
      await finishBurst();
    }
    for (const level of ["auto", "max"]) {
      selectedLevel = level;
      button.click();
      assert.equal(dom.window.document.querySelector(".effort-confetti"), null);
    }
    selectedLevel = "ultracode";
    reducedMotion = true;
    button.click();
    assert.equal(dom.window.document.querySelector(".effort-confetti"), null);
    reducedMotion = false;
    button.click();
    assert.equal(dom.window.document.querySelectorAll(".effort-confetti > span").length, 14);
    assert.equal(dom.window.document.querySelector(".effort-confetti")?.getAttribute("aria-hidden"), "true");
    button.click();
    assert.equal(completions.length, 14);
    await finishBurst();
  } finally {
    await close();
  }
});
