import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rmDir, runCli, standInPlugin, tmp, writeConfig } from "./e2e/harness.ts";

const s32 = "x".repeat(32);
const KEYS = "CAPABILITY CORE_SIGNING PORTAL_IDENTITY SKILL_SIGNING OIDC_CLIENT PORTAL_SESSION".split(" ");
const ENV = `PUBLIC_API_URL=http://qm-acme-core:8080\nOIDC_CLIENT_ID=c\nPORTAL_EXPECTED_TEAM_ID=T1\nCONNECTOR_SECRET_KEY=${s32}\n${KEYS.map((k) => `${k}_SECRET=${s32}`).join("\n")}\n`;

const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require("node:fs");
const [cmd, ...rest] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, cmd + "\\n");
if (process.env.FAKE_DOWN === "1") { console.error("Cannot connect to the Docker daemon"); process.exit(1); }
const s = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, "utf8"));
const save = () => fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(s));
if (cmd === "version") console.log("28.0");
else if (cmd === "run") {
  const l = {};
  for (let i = 0; i < rest.length; i++) if (rest[i] === "--label") { const [k, ...v] = rest[++i].split("="); l[k] = v.join("="); }
  s.containers[rest[rest.indexOf("--name") + 1]] = l; save(); console.log("cid");
} else if (cmd === "rm") { delete s.containers[rest.at(-1)]; save(); }
else if (cmd === "inspect") { if (!s.containers[rest.at(-1)]) { console.error("No such object"); process.exit(1); } console.log("true"); }
else if (cmd === "ps") {
  const f = rest[rest.indexOf("--filter") + 1]?.slice(6) ?? "";
  const [fk, ...fv] = f.split("=");
  for (const [n, l] of Object.entries(s.containers)) if (!f || l[fk] === fv.join("=")) console.log(n + "\\t" + (l["qm.sandbox"] ?? ""));
} else if (cmd === "volume" && rest[0] === "inspect") { console.error("No such volume"); process.exit(1); }
`;

test("docker up/plan catch stale org services before mutation while keeping valid, sandbox, and other-org containers", () => {
  const dep = tmp("docker-stale");
  const [bin, state, log] = [join(dep, ".bin"), join(dep, ".state.json"), join(dep, ".docker.log")];
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dep, ".env"), ENV);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  const seed = { "qm-other-watcher": { "qm.org": "other" }, "qm-sbx-1": { "qm.org": "acme", "qm.sandbox": "1" } };
  writeFileSync(state, JSON.stringify({ containers: seed }));
  standInPlugin(dep, "widget");
  const cfg = (plugins: Array<{ name: string; image: string }>) =>
    writeConfig(dep, { orgId: "acme", target: "docker", services: ["core"], plugins });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    XDG_CONFIG_HOME: join(dep, ".xdg"),
    FAKE_STATE: state,
    FAKE_LOG: log,
    DATABASE_URL: undefined,
  };
  const cli = (args: string[], extra: Record<string, string | undefined> = {}) =>
    runCli(args, { cwd: dep, withRepoEnv: false, env: { ...env, ...extra } });
  try {
    cfg([{ name: "watcher", image: "ghcr.io/example/watcher:1" }]);
    assert.equal(cli(["up"]).code, 0);
    const clean = cli(["plan"]);
    assert.equal(clean.code, 0, clean.out);
    assert.doesNotMatch(clean.stderr, /stale Docker service|were not checked/);
    assert.equal(cli(["up"]).code, 0);
    cfg([{ name: "watcher-v2", image: "ghcr.io/example/watcher:2" }]);
    const dry = cli(["plan"]);
    assert.equal(dry.code, 0, dry.out);
    assert.match(dry.stderr, /org "acme".*watcher \(qm-acme-watcher\)/);
    assert.match(dry.stderr, /qm down.*qm up.*--build-from.*qm up/s);
    const beforeLog = readFileSync(log, "utf8");
    const beforeState = readFileSync(state, "utf8");
    const apply = cli(["up"]);
    assert.equal(apply.code, 1, apply.out);
    assert.match(apply.stderr, /org "acme".*watcher \(qm-acme-watcher\)/);
    assert.match(apply.stderr, /state\.json.*DATABASE_URL/);
    assert.equal(readFileSync(state, "utf8"), beforeState);
    assert.deepEqual(readFileSync(log, "utf8").slice(beforeLog.length).trim().split("\n"), ["version", "ps"]);
    const offline = cli(["plan"], { FAKE_DOWN: "1" });
    assert.equal(offline.code, 0, offline.out);
    assert.match(offline.stderr, /were not checked/);
  } finally {
    rmDir(dep);
  }
});
