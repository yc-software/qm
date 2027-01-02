import assert from "node:assert/strict";
import { test } from "node:test";
import { validIcon } from "../src/util/icon.ts";

test("validIcon accepts one emoji, a named custom emoji, or an https image URL", () => {
  const emoji = (value: string) => ({ kind: "emoji", value });
  for (const ok of [
    ...["🚢", "👩🏽‍💻", "🏳️‍🌈", "🇺🇸", "❤️"].map(emoji),
    { kind: "custom", name: "party_parrot" },
    { kind: "image", url: "https://example.com/a.png" },
  ])
    assert.ok(validIcon(ok), `accepts ${JSON.stringify(ok)}`);
  assert.ok(validIcon(null));
  for (const bad of [
    ...["", "abc", "🚢 ship", "🚢🚢", "©️🚢", "<img>"].map(emoji),
    { kind: "custom", name: "" },
    { kind: "custom", name: "x", extra: 1 },
    { kind: "image", url: "http://example.com/a.png" },
    { kind: "image", url: "data:image/png;base64,YWJj" },
    "🚢",
    ":shipit:",
    42,
  ])
    assert.ok(!validIcon(bad), `rejects ${JSON.stringify(bad)}`);
});
