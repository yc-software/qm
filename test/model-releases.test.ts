import assert from "node:assert/strict";
import test from "node:test";
import { withReleaseOrder } from "../src/model/model-releases.ts";

test("catalog order puts each provider family's newest version first and marks it latest", () => {
  const labels = ["gpt-5.6-sol", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra", "sonnet"];
  const ordered = withReleaseOrder(labels.map((label) => ({ label, provider: "openai" })));
  assert.deepEqual(
    ordered.map(({ label, latest }) => [label, latest]),
    [
      ["gpt-6.3-astra", true],
      ["gpt-6.2-sol", true],
      ["gpt-6.2-astra", false],
      ["gpt-5.6-sol", false],
      ["sonnet", true],
    ],
  );
});
