import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

test("Slack onboarding launches directly and verifies connection on return", async () => {
  const h = await harness({ path: "/", welcome: true });
  const previousFetch = globalThis.fetch;
  let status: Record<string, unknown> = { configured: false, installAvailable: true };
  let statusCode = 200;
  let launchCode = 200;
  let launchMessage: string | undefined;
  let releaseStatus: () => void = () => {};
  const initialStatus = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  const launches: RequestInit[] = [];
  let answered = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "/api/admin/slack-installation") {
      await initialStatus;
      answered++;
      return Response.json(status, { status: statusCode });
    }
    if (String(input) === "/api/admin/slack-installation/start") {
      launches.push(init!);
      if (launchMessage)
        return Response.json({ error: "slack_installation_unavailable", message: launchMessage }, { status: 502 });
      return Response.json({ url: "https://slack-service.example/install/launch?ticket=test" }, { status: launchCode });
    }
    return previousFetch(input, init);
  };
  const element = document.createElement("qm-onboarding-slack");
  let installed = 0;
  element.addEventListener("slack-installed", () => installed++);
  const text = () => element.textContent ?? "";
  const refocus = async () => {
    const seen = answered;
    window.dispatchEvent(new window.Event("focus"));
    await until(() => answered > seen);
  };
  try {
    h.releaseSessions();
    await h.boot();
    document.body.append(element);
    await until(() => element.querySelector("button")?.disabled === true);
    assert.equal(element.querySelector<HTMLButtonElement>("button")!.disabled, true);
    element.querySelector<HTMLButtonElement>("button")!.click();
    assert.equal(launches.length, 0);
    releaseStatus();
    await until(() => element.querySelector("button")?.disabled === false);
    assert.match(text(), /Add to Slack/);
    assert.match(text(), /Choose your company’s own workspace, not a shared community one\./);
    assert.doesNotMatch(text(), /QM added to Slack/);
    const browserUrls: string[] = [];
    Object.assign(window, {
      qmDesktop: {
        openBrowser: async (url: string) => {
          browserUrls.push(url);
        },
      },
    });
    element.querySelector<HTMLButtonElement>("button")!.click();
    await until(() => browserUrls.length > 0);
    assert.deepEqual(browserUrls, ["/settings/slack-settings?slack=install"]);
    assert.equal(launches.length, 0);
    Reflect.deleteProperty(window, "qmDesktop");
    let submitted: HTMLFormElement | undefined;
    const popupDocument = document.implementation.createHTMLDocument();
    const createElement = popupDocument.createElement.bind(popupDocument);
    popupDocument.createElement = ((tag: string) => {
      const node = createElement(tag);
      if (tag === "form")
        (node as HTMLFormElement).submit = () => {
          submitted = node as HTMLFormElement;
        };
      return node;
    }) as typeof popupDocument.createElement;
    let closed = false;
    const popup = {
      opener: window,
      document: popupDocument,
      closed: false,
      close() {
        closed = true;
      },
    };
    window.open = () => popup as unknown as Window;
    element.querySelector<HTMLButtonElement>("button")!.click();
    await until(() => submitted !== undefined);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].method, "POST");
    assert.deepEqual(JSON.parse(launches[0].body as string), { step: "install" });
    assert.equal(submitted?.method, "post");
    assert.equal(submitted?.action, "https://slack-service.example/install/launch?ticket=test");
    assert.equal(popup.opener, null);
    assert.doesNotMatch(text(), /QM added to Slack/);
    status = { configured: true, setup: { connected: true } };
    await refocus();
    assert.match(text(), /QM added to Slack/);
    assert.equal(element.querySelector("button"), null);
    assert.ok(element.querySelector(".welcome-slack.slack-installed"));
    assert.equal(installed, 1);
    await refocus();
    assert.equal(installed, 1);
    for (const next of [
      { configured: true, setup: { connected: false } },
      { configured: true, setupUnavailable: true },
    ]) {
      status = { ...next, installAvailable: true };
      await refocus();
      assert.doesNotMatch(text(), /QM added to Slack/);
    }
    statusCode = 503;
    await refocus();
    assert.doesNotMatch(text(), /Could not|Check again/);
    assert.equal(element.querySelector('[role="status"]'), null, "a failed status check shows no error text");
    window.open = () => null;
    element.querySelector<HTMLButtonElement>(".welcome-slack")!.click();
    await until(() => /Allow a new tab/.test(text()));
    window.open = () => popup as unknown as Window;
    launchCode = 502;
    element.querySelector<HTMLButtonElement>(".welcome-slack")!.click();
    await until(() => /Could not start Slack installation/.test(text()));
    assert.equal(closed, true);
    assert.equal(element.querySelector<HTMLButtonElement>(".welcome-slack")!.disabled, false);
    launchMessage = "Slack installation isn't enabled for this workspace yet.";
    element.querySelector<HTMLButtonElement>(".welcome-slack")!.click();
    await until(() => /isn't enabled for this workspace yet/.test(text()));
    launchMessage = undefined;
    statusCode = 200;
    status = { configured: false, setupUnavailable: true, installAvailable: false };
    await refocus();
    assert.doesNotMatch(text(), /isn't enabled/);
    launchMessage = "Slack installation isn't enabled for this workspace yet.";
    element.querySelector<HTMLButtonElement>(".welcome-slack")!.click();
    await until(() => /isn't enabled for this workspace yet/.test(text()));
    launchMessage = undefined;
    status = { configured: false };
    await refocus();
    const fallback = { opener: window, location: { href: "" } };
    window.open = () => fallback as unknown as Window;
    const count = launches.length;
    element.querySelector<HTMLButtonElement>(".welcome-slack")!.click();
    await until(() => fallback.location.href !== "");
    assert.equal(fallback.location.href, "/settings/slack-settings?setup=slack");
    assert.equal(launches.length, count);
  } finally {
    releaseStatus();
    element.remove();
    globalThis.fetch = previousFetch;
    await h.close();
  }
});
