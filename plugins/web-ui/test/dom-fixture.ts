import type { ConstructorOptions } from "jsdom";
import type { PluginOption } from "vite";
import { browserEnv } from "./browser-env.ts";

export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("composer did not settle");
}

export async function createDomFixture(options: { dom?: ConstructorOptions; plugins?: PluginOption[] } = {}) {
  const env = await browserEnv({ dom: { pretendToBeVisual: false, ...options.dom }, plugins: options.plugins });
  const host = env.dom.window.document.getElementById("main")!;
  const close = async () => {
    try {
      const { render } = await env.vite.ssrLoadModule("lit");
      render(null, host);
    } finally {
      await env.close();
    }
  };
  return { dom: env.dom, vite: env.vite, host, close };
}
