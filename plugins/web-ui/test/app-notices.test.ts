import assert from "node:assert/strict";
import test from "node:test";
import { withAppDetailNotice, withAppListNotice, type AppNotices } from "../src/app-notices.ts";

test("list notices cannot erase another app's detail error", () => {
  const notices: AppNotices = { list: "Archiving A…", detail: { id: "B", text: "Could not load B." } };
  for (const list of ["", "Archive A failed."])
    assert.deepEqual(withAppListNotice(notices, list).detail, notices.detail);
});

test("detail notice updates preserve list status", () => {
  const notices = withAppDetailNotice({ list: "Refreshing apps…", detail: null }, "B", "Could not load B.");
  assert.equal(notices.list, "Refreshing apps…");
});
