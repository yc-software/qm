import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../../src/api/server.ts";
import type { Config } from "../../src/config.ts";
import { buildApp, testCore } from "./build-app.ts";
import { testConfig } from "./test-config.ts";

export function startTestServer(config: Config = testConfig()) {
  const built = buildApp(config);
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}
