import assert from "node:assert/strict";
import test from "node:test";
import { harness, welcomeSeeds } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

export function hostReturnTest(name: string, opts: { host: string; returns: boolean; afterAppConnection?: boolean }) {
  test(name, async () => {
    const page = opts.afterAppConnection ? "/s/sess-deep" : "/settings/connections";
    const target = `http://localhost${page}#back-at-host`;
    const h = await harness({
      path: opts.afterAppConnection
        ? `${page}?composioReturn=return-nonce&status=success&connectedAccountId=ca_test`
        : `${page}?connect=slack&hostReturn=${encodeURIComponent(target)}`,
      welcome: opts.afterAppConnection,
      connectionReturn: opts.afterAppConnection,
      api: (path) => {
        if (path === "/api/composio/slack") return Response.json({ connected: true, user: "Alice", workspace: "Acme" });
        if (path !== "/me") return undefined;
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          chatSurfaces: [{ kind: "partner-chat", label: "Community chat", url: opts.host }],
          welcome: welcomeSeeds,
        });
      },
    });
    try {
      if (opts.afterAppConnection)
        sessionStorage.setItem("qm-host-return", JSON.stringify({ target, path: page, flow: "apps" }));
      await h.boot();
      await until(() => /(Gmail|Alice · Acme)\s*Connected/.test(h.mainText()), h.mainText);
      if (opts.returns)
        await until(
          () => location.hash === "#back-at-host",
          () => location.href,
        );
      assert.equal(location.href, `http://localhost${page}${opts.returns ? "#back-at-host" : ""}`);
    } finally {
      await h.close();
    }
  });
}
