import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";

test("a conversation keeps its own model until the setting it ran under changes", async () => {
  const built = buildApp(testConfig({}));
  const turn = async (model?: string) =>
    (
      await built.app.turn({
        surface: "test",
        actor: { externalId: "alice" },
        conversation: { kind: "dm", threadRef: "dm:D_ALICE" },
        text: "hi",
        ...(model ? { model } : {}),
      })
    ).runtime?.modelId;
  await built.config.setRuntimeSelection(personalScope("alice"), { modelId: "gpt-5.5" });
  assert.equal(await turn("claude-sonnet-4-6"), "claude-sonnet-4-6");
  assert.equal(await turn(), "claude-sonnet-4-6");
  await built.config.setRuntimeSelection(personalScope("alice"), { modelId: "claude-opus-4-8" });
  assert.equal(await turn(), "claude-opus-4-8");
  assert.equal(await turn(), "claude-opus-4-8");
});
