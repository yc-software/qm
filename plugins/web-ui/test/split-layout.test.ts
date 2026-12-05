import { test } from "node:test";
import assert from "node:assert/strict";
import { halfBox } from "../src/split-landing.ts";
import { besideEdge, layoutNeedsSessionList } from "../src/split-layout.ts";

test("a restored canvas needs the session list only for panes that remember a thread but not its session", () => {
  const layout = (params: object[]): object => ({
    panels: Object.fromEntries(params.map((p, i) => [`p${i}`, { id: `p${i}`, params: p }])),
  });
  assert.equal(layoutNeedsSessionList(layout([{ sessionId: "s1", threadRef: "t1" }, { sessionId: "s2" }])), false);
  assert.equal(layoutNeedsSessionList(layout([{}, { scopeId: "personal:a" }])), false, "blank panes name nothing");
  assert.equal(layoutNeedsSessionList(layout([{ sessionId: "s1" }, { threadRef: "t2" }])), true, "one is enough");
  assert.equal(layoutNeedsSessionList(layout([{ sessionId: "", threadRef: "t1" }])), true, "empty is not an id");
  assert.equal(layoutNeedsSessionList(null), true);
  assert.equal(layoutNeedsSessionList({}), true, "no panels map");
  assert.equal(layoutNeedsSessionList({ panels: { p0: {} } }), false, "a panel with no params seeds a blank pane");
});

test("a new pane opens along the longer side of the pane it splits, and Alt flips it", () => {
  assert.equal(besideEdge(1160, 900), "right");
  assert.equal(besideEdge(570, 888), "bottom");
  assert.equal(besideEdge(570, 888, true), "right");
  assert.equal(besideEdge(1160, 900, true), "bottom");
  assert.equal(besideEdge(0, 0), "right", "an unmeasured pane splits to the right");
});

test("the landing sheet covers the half of the pane that a split hands to the new chat", () => {
  const pane = { x: 6, y: 6, width: 571, height: 888 };
  assert.deepEqual(halfBox(pane, "left"), { x: 6, y: 6, width: 282.5, height: 888 });
  assert.deepEqual(halfBox(pane, "right"), { x: 294.5, y: 6, width: 282.5, height: 888 });
  assert.deepEqual(halfBox(pane, "top"), { x: 6, y: 6, width: 571, height: 441 });
  assert.deepEqual(halfBox(pane, "bottom"), { x: 6, y: 453, width: 571, height: 441 });
});
