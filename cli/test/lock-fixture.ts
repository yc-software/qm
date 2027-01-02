import type { TestContext } from "node:test";

export function hurryLockClock(t: TestContext): void {
  let now = Date.now();
  t.mock.method(Date, "now", () => (now += 1_000));
}
