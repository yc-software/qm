import assert from "node:assert/strict";

export async function until(
  check: () => boolean,
  label: string | (() => unknown) = "condition did not settle",
): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(typeof label === "string" ? label : String(label()));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
