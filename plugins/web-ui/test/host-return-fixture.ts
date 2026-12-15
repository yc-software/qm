import assert from "node:assert/strict";
import test from "node:test";
import { harness, welcomeSeeds } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

export function hostReturnTest(name: string, opts: { host: string; returns: boolean; flow?: "app" | "install" }) {
  test(name, async () => {
    const app = opts.flow === "app";
    const pages = { app: "/s/sess-deep", install: "/settings/slack-settings?slack=install" };
    const page = opts.flow ? pages[opts.flow] : "/settings/connections";
    const target = `http://localhost${page}#back-at-host`;
    const h = await harness({
      path: app
        ? `${page}?composioReturn=return-nonce&status=success&connectedAccountId=ca_test`
        : `${page}${opts.flow ? "&" : "?connect=slack&"}hostReturn=${encodeURIComponent(target)}`,
      welcome: app,
      connectionReturn: app,
      api: (path) => {
        if (path === "/api/composio/slack") return Response.json({ connected: true, user: "Alice", workspace: "Acme" });
        if (path === "/api/admin/slack-installation") return Response.json({ configured: true, source: "env" });
        if (path !== "/me") return undefined;
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          permissions: ["admin"],
          chatSurfaces: [{ kind: "partner-chat", label: "Community chat", url: opts.host }],
          welcome: welcomeSeeds,
        });
      },
    });
    try {
      if (app) sessionStorage.setItem("qm-host-return", JSON.stringify({ target, path: page, flow: "apps" }));
      await h.boot();
      if (opts.returns)
        await until(
          () => location.hash === "#back-at-host",
          () => location.href,
        );
      else await until(() => /(Gmail|Alice · Acme)\s*Connected/.test(h.mainText()), h.mainText);
      assert.equal(location.href, `http://localhost${page}${opts.returns ? "#back-at-host" : ""}`);
    } finally {
      await h.close();
    }
  });
}
