import { JSDOM, type ConstructorOptions, type DOMWindow } from "jsdom";
import type { PluginOption } from "vite";
import { testViteServer, type TestViteServer } from "./vite-server.ts";

export interface BrowserEnv {
  dom: JSDOM;
  win: DOMWindow;
  vite: TestViteServer;
  close: () => Promise<void>;
}

export async function browserEnv(
  options: {
    dom?: ConstructorOptions;
    html?: string;
    fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    plugins?: PluginOption[];
    window?: (dom: JSDOM) => DOMWindow;
  } = {},
): Promise<BrowserEnv> {
  const dom = new JSDOM(options.html ?? '<!doctype html><div id="app"></div><main id="main"></main>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
    ...options.dom,
  });
  const win = options.window?.(dom) ?? dom.window;
  Object.defineProperty(win, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  win.HTMLElement.prototype.getAnimations = () => [];
  win.HTMLElement.prototype.scrollIntoView = () => {};
  win.HTMLElement.prototype.scrollTo = () => {};
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const track = <T extends ReturnType<typeof setTimeout>>(id: T): T => (timers.add(id), id);
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLFormElement: win.HTMLFormElement,
    FormData: win.FormData,
    HTMLAnchorElement: win.HTMLAnchorElement,
    HTMLDetailsElement: win.HTMLDetailsElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLButtonElement: win.HTMLButtonElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    InputEvent: win.InputEvent,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: win.PointerEvent,
    customElements: win.customElements,
    DOMParser: win.DOMParser,
    getComputedStyle: win.getComputedStyle.bind(win),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      readonly inView: IntersectionObserverCallback;
      constructor(inView: IntersectionObserverCallback) {
        this.inView = inView;
      }
      observe(target: Element) {
        this.inView([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never);
      }
      unobserve() {}
      disconnect() {}
    },
    EventSource: undefined,
    fetch: options.fetch ?? globalThis.fetch,
    setTimeout: ((...args: Parameters<typeof setTimeout>) => track(realSetTimeout(...args))) as typeof setTimeout,
    setInterval: ((...args: Parameters<typeof setInterval>) => track(realSetInterval(...args))) as typeof setInterval,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      track(realSetTimeout(() => callback(Date.now()), 0)) as unknown as number,
    cancelAnimationFrame: clearTimeout,
  };
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const restore = () => {
    for (const id of timers) clearTimeout(id);
    dom.window.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  let vite: TestViteServer;
  try {
    vite = await testViteServer({
      plugins: options.plugins,
    });
  } catch (error) {
    restore();
    throw error;
  }
  return {
    dom,
    win,
    vite,
    close: async () => {
      try {
        await vite.close();
      } finally {
        restore();
      }
    },
  };
}
