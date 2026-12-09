import { Agent, createServer as createHttpServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import type { InlineConfig, ViteDevServer } from "vite";
import { ESModulesEvaluator, ModuleRunner, createNodeImportMeta } from "vite/module-runner";

type Config = Pick<InlineConfig, "root" | "configFile" | "plugins">;
export type TestViteServer = Pick<ViteDevServer, "ssrLoadModule" | "close"> & {
  moduleGraph: { invalidateAll(): void };
};

const SHARED_URL = "QM_WEB_UI_TEST_VITE_URL";
const root = new URL("..", import.meta.url).pathname;
let shared: { vite: ViteDevServer; http: Server } | undefined;

export async function createTestViteServer(config: Config = {}): Promise<ViteDevServer> {
  const { createServer } = await import("vite");
  return createServer({
    ...config,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });
}

export async function testViteServer(config: Config = {}): Promise<TestViteServer> {
  const url = process.env[SHARED_URL];
  const shareable =
    !config.plugins && config.configFile === undefined && [undefined, root, root.slice(0, -1)].includes(config.root);
  return url && shareable ? remoteViteServer(url) : createTestViteServer(config);
}

export async function globalSetup() {
  const vite = await createTestViteServer({ root });
  const http = createHttpServer(async (req, res) => {
    res.end(JSON.stringify(await vite.environments.ssr.hot.handleInvoke((await json(req)) as never)));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  process.env[SHARED_URL] = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  shared = { vite, http };
}

export async function globalTeardown() {
  shared?.http.close();
  await shared?.vite.close();
}

const agent = new Agent({ keepAlive: true });

function invoke(url: string, payload: unknown): Promise<never> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", agent }, (res) => json(res).then(resolve as never, reject));
    req.on("error", reject).end(JSON.stringify(payload));
  });
}

function remoteViteServer(url: string): TestViteServer {
  const loading = new Set<Promise<unknown>>();
  const transport = {
    invoke: (payload: unknown) => {
      const pending = invoke(url, payload);
      loading.add(pending);
      const settle = () => loading.delete(pending);
      pending.then(settle, settle);
      return pending;
    },
  };
  const options = {
    transport,
    createImportMeta: createNodeImportMeta,
    sourcemapInterceptor: false as const,
    hmr: false,
  };
  const runner = new ModuleRunner(options, new ESModulesEvaluator());
  return {
    ssrLoadModule: (id) => runner.import(id),
    moduleGraph: { invalidateAll: () => runner.clearCache() },
    close: async () => {
      while (loading.size) await Promise.allSettled(loading);
      await runner.close();
    },
  };
}
