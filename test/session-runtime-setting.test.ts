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

  await built.config.setRuntimeSelection(personalScope("alice"), { modelId: "retired-model" });
  await built.config.setRuntimeSelection("org:default-org", { modelId: "claude-haiku-4-5" });
  assert.equal(await turn(), "claude-haiku-4-5");
  await built.config.setRuntimeSelection("org:default-org", { modelId: "claude-sonnet-4-6" });
  assert.equal(await turn(), "claude-sonnet-4-6");
});

for (const setting of ["testvendor/cold-persona-model", "gateway/unavailable/qa-model"])
  test(`a new persona conversation keeps its model over ${setting}`, async () => {
    const built = buildApp(testConfig({ openrouterApiKey: "test-only" }), {
      modelCredentialFetch: async () =>
        Response.json({
          data: [
            {
              id: "testvendor/cold-persona-model",
              name: "Cold model",
              supported_parameters: ["tools"],
              context_length: 8192,
              top_provider: { max_completion_tokens: 2048 },
              pricing: { prompt: "0.01", completion: "0.01" },
              architecture: { input_modalities: ["text"] },
            },
          ],
        }),
    });
    const personas = built.app.personas!;
    const persona = await personas.create("alice", { name: "Ada", icon: { kind: "emoji", value: "📎" } });
    assert.equal(persona.status, "ok");
    const channel = "channel:C_ADA";
    const access = await personas.setAccess("alice", persona.value.id, [
      { scopeId: personalScope("alice"), role: "owner" },
      { scopeId: channel, role: "read", pinned: true },
    ]);
    assert.equal(access.status, "ok");
    await built.config.setRuntimeSelection(channel, { modelId: setting });
    await built.config.setRuntimeSelection(`persona:${persona.value.id}`, { modelId: "claude-sonnet-4-6" });
    const result = await built.app.turn({
      surface: "test",
      actor: { externalId: "alice" },
      conversation: { kind: "channel", channelRef: "C_ADA", threadRef: "channel:C_ADA:t1" },
      text: "hi",
    });
    assert.equal(result.status, "ok");
    assert.equal(result.runtime?.modelId, "claude-sonnet-4-6");
    assert.equal(result.runtime?.settingModelId, setting);
  });
