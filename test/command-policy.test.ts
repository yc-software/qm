import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultOrgPolicy,
  composePolicy,
  evaluateCommand,
  evaluateCommandWithLayer,
  parseCommandPolicy,
  scannableCommand,
} from "../src/policy/command-policy.ts";
import type { CommandPolicy, CommandRule } from "../src/types.ts";
import { SHELL_ARG_MAX_BYTES } from "../src/util/shell.ts";
import { OPERATOR_COMMAND_RULES } from "./support/command-rules.ts";

test("the scan budget applies across sibling scripts before any allow rule", () => {
  const allow = { pattern: "sh", decision: "allow" } as const;
  const batch = (length: number) => Array.from({ length }, (_, i) => `sh -c 'echo ${i}'`).join("; ");
  assert.equal(evaluateCommand(batch(64), defaultOrgPolicy()).decision, "allow");
  const command = batch(65);
  assert.equal(evaluateCommand(command, { mode: "allowlist", rules: [allow] }).decision, "deny");
  assert.equal(evaluateCommandWithLayer(command, defaultOrgPolicy(), [allow]).decision, "deny");
  assert.equal(scannableCommand("sh -c 'echo ok'; sh -c 'echo ok'"), "sh -c ''; sh -c ''\necho ok\necho ok");
});

test("aggregate parser input and emitted text have separate byte budgets", () => {
  const data = "0".repeat(SHELL_ARG_MAX_BYTES / 2);
  const check = (command: string) => evaluateCommand(command, defaultOrgPolicy());
  assert.equal(check(`echo ${data}`).decision, "allow");
  assert.equal(check(`sh -c 'echo ${data}'`).reason, "command exceeds policy scan input byte budget");
  assert.equal(check(`printf %s ${data} | node`).reason, "command exceeds policy scan output byte budget");
});

function operatorPolicy(): CommandPolicy {
  const parsed = parseCommandPolicy({ mode: "denylist", rules: OPERATOR_COMMAND_RULES });
  assert.ok("policy" in parsed);
  return parsed.policy;
}

test("the built-in org policy has no rules, so destructive commands run without approval", () => {
  const p = defaultOrgPolicy();
  assert.deepEqual(p, { mode: "denylist", rules: [] });
  for (const command of ["rm -rf build", "git push --force origin main", 'psql -c "DROP TABLE users"']) {
    assert.equal(evaluateCommand(command, p).decision, "allow", command);
  }
  assert.equal(evaluateCommand("mkfs.ext4 /dev/sda", p).decision, "allow");
});

test("operator-configured rules gate recursive delete and deny fork bomb", () => {
  const p = composePolicy(defaultOrgPolicy(), operatorPolicy());
  assert.equal(evaluateCommand("rm -rf build", p).decision, "require_approval");
  assert.equal(evaluateCommand("mkfs.ext4 /dev/sda", p).decision, "deny");
});

test("evaluateCommand surfaces the matched rule's identity (its pattern) as the grant key", () => {
  const p: CommandPolicy = {
    mode: "denylist",
    rules: [{ pattern: "\\bzz-tool\\b", decision: "require_approval", reason: "ZZ tool" }],
  };
  const r = evaluateCommand("run zz-tool now", p);
  assert.equal(r.decision, "require_approval");
  assert.equal(r.approvalKey, "\\bzz-tool\\b");
});

test("recursive delete is gated in every flag form and order", () => {
  const p = operatorPolicy();
  const gated = [
    "rm -r build",
    "rm -rf build",
    "rm -fr build",
    "rm -f -r build",
    "rm -Rf build",
    "rm --recursive --force build",
    "rm --force --recursive build",
    "rm -v -rf build",
  ];
  for (const c of gated) {
    assert.equal(evaluateCommand(c, p).decision, "require_approval", `expected gate: ${c}`);
  }
  assert.equal(evaluateCommand("rm file.txt", p).decision, "allow");
  assert.equal(evaluateCommand("rm -f file.txt", p).decision, "allow");
});

test("fork bomb is denied", () => {
  const p = operatorPolicy();
  assert.equal(evaluateCommand(":(){ :|:& };:", p).decision, "deny");
  assert.equal(evaluateCommand(":() { :|:& };:", p).decision, "deny");
});

test("benign command is allowed in denylist mode", () => {
  assert.equal(evaluateCommand("echo hello", operatorPolicy()).decision, "allow");
});

test("scope rules can tighten but org floor wins (evaluated first)", () => {
  const scope: CommandPolicy = {
    mode: "denylist",
    rules: [{ pattern: "rm -rf", decision: "allow" }],
  };
  const composed = composePolicy(operatorPolicy(), scope);
  assert.equal(evaluateCommand("rm -rf build", composed).decision, "require_approval");
});

test("first-match-wins in rule order: an operator allow carve-out before a broader require_approval still allows", () => {
  const policy: CommandPolicy = {
    mode: "denylist",
    rules: [
      { pattern: "git push origin staging", decision: "allow" },
      { pattern: "git push", decision: "require_approval", reason: "review pushes" },
    ],
  };
  assert.equal(evaluateCommand("git push origin staging", policy).decision, "allow");
  assert.equal(evaluateCommand("git push origin main", policy).decision, "require_approval");
});

test("bare-word unquoting widens allow carve-outs too: a quoted command now matches and short-circuits a later require_approval rule", () => {
  const policy: CommandPolicy = {
    mode: "denylist",
    rules: [
      { pattern: "\\bgit\\s+push\\s+origin\\s+staging\\b", decision: "allow" },
      { pattern: "\\bgit\\s+push\\b", decision: "require_approval", reason: "review pushes" },
    ],
  };
  assert.equal(evaluateCommand("git push origin 'staging'", policy).decision, "allow");
  assert.equal(evaluateCommand('git push origin "staging"', policy).decision, "allow");
  assert.equal(evaluateCommand("git push origin 'staging extra'", policy).decision, "require_approval");
});

test("force push requires approval in long AND short flag forms (configured rule)", () => {
  const p = operatorPolicy();
  assert.equal(evaluateCommand("git push --force origin main", p).decision, "require_approval");
  assert.equal(evaluateCommand("git push -f origin feature", p).decision, "require_approval");
  assert.equal(evaluateCommand("git push --force-with-lease", p).decision, "require_approval");
  assert.equal(evaluateCommand("git push origin main", p).decision, "allow");
  assert.equal(evaluateCommand("git push -u origin feature", p).decision, "allow");
});

test("deployment rules replace tool-specific hard-coded command denials", () => {
  const policy = operatorPolicy();
  const layer: CommandRule[] = [
    {
      pattern: "\\bacmecli\\b[^;|&]*\\blogin\\b",
      decision: "deny",
      reason: "this deployment authenticates acmecli ambiently",
    },
  ];
  assert.equal(evaluateCommand("acmecli login", policy).decision, "allow", "generic core has no vendor policy");
  const denied = [
    "acmecli login",
    "acmecli login --use-device-code",
    "echo ready && acmecli 'login'",
    "echo ready | acmecli login",
    'echo "$(acmecli login)"',
    "sudo acmecli login",
    "sudo -u root acmecli login",
    "env DEBUG=1 acmecli login",
    "FOO=1 acmecli login",
    "FOO= acmecli login",
    "time acmecli login",
    "nice acmecli login",
    "timeout 5 acmecli login",
    "if acmecli login; then echo impossible; fi",
    "/usr/local/bin/acmecli login",
    "  acmecli login",
    "echo `acmecli login`",
    'echo "`acmecli login`"',
    "acmecli \\\n login",
    "command -- acmecli login",
    "exec -- acmecli login",
    "exec -l acmecli login",
    "env -- acmecli login",
    "/usr/bin/env acmecli login",
    "/usr/bin/nice acmecli login",
    "nice -n5 acmecli login",
    "timeout --signal TERM 5 acmecli login",
    "bash -c 'acmecli login'",
    "sh -c 'acmecli login'",
    "eval 'acmecli login'",
    "acme''cli login",
    "coproc acmecli login",
    "xargs acmecli login",
    "acmecli --env production login",
    "acmecli --verbose login",
    "acmecli --refresh-cache login",
    "2>/dev/null acmecli login",
    ">out acmecli login",
    "nohup acmecli login",
    "env -S 'acmecli login'",
    "env --split-string='acmecli login'",
    "command acmecli login -v",
    "command -- acmecli login -V",
    "$'acmecli' login",
    ["bash <<EOF >login.log", "acmecli login", "EOF"].join("\n"),
    ["cat <<EOF | bash >login.log", "acmecli login", "EOF"].join("\n"),
    "2>&1 acmecli login",
    "env -S'acmecli login'",
    "bash -O extglob -c 'acmecli login'",
    "bash --rcfile /dev/null -c 'acmecli login'",
    "$'acme\\x63li' login",
  ];
  for (const c of denied) {
    const r = evaluateCommandWithLayer(c, policy, layer);
    assert.equal(r.decision, "deny", `expected deny: ${c}`);
    assert.match(r.reason ?? "", /authenticates acmecli ambiently/);
  }
  for (const c of [
    "gh auth login",
    "gcloud auth login --no-launch-browser",
    "acmecli status",
    "echo 'acmecli login'",
  ]) {
    assert.notEqual(evaluateCommandWithLayer(c, policy, layer).decision, "deny", `must not deny: ${c}`);
  }
});

test("a dangerous-looking pattern inside data (heredoc body, quoted literal) is NOT gated", () => {
  const p = operatorPolicy();
  const writeHeredoc = [
    "cat > test/x.ts <<EOF",
    'const c = "!run git push --force origin main";',
    "rm -rf node_modules // in a comment",
    "EOF",
  ].join("\n");
  assert.equal(evaluateCommand(writeHeredoc, p).decision, "allow");
  assert.equal(evaluateCommand("echo 'rm -rf /'", p).decision, "allow");
  assert.equal(evaluateCommand('git commit -m "drop table users"', p).decision, "allow");
});

test("quotes, comments, and line continuations are read the way the shell reads them", () => {
  const p = operatorPolicy();
  for (const command of [
    `echo 'a"b'; rm -rf /tmp/x; echo "c'"`,
    "r\\\nm -rf /tmp/x",
    "rm -r\\\nf /tmp/x",
    "sudo psql -c 'drop table t'",
    "printf 'rm -rf /tmp/x' | bash > log",
    "psql <<< 'drop table users'",
    "pgcli app <<EOF\ndrop table users;\nEOF",
    `echo 'import os; os.system("rm -rf /")' | python3`,
    "rm \\\n  -rf /tmp/x",
    'bash -c "r\\\nm -rf /tmp/x"',
    "psql -c 'select 1 # 2; drop table t'",
    "ba\\\n\\\nsh -c 'rm -rf /tmp/x'",
    "echo 'rm -rf /tmp/x' | ba\\\n\\\nsh",
    "bash <<\\\n< 'rm -rf /tmp/x'",
    "bash <<EOF\nrm -rf /\nEOF",
    "cat <<EOF | bash\nrm -rf /\nEOF",
    'echo "$(rm -rf /tmp/x)"',
  ]) {
    assert.equal(evaluateCommand(command, p).decision, "require_approval", command);
  }
  for (const command of [
    "ls # rm -rf /",
    "git push origin main # --force",
    "cat > x <<END-OF\nrm -rf /\nEND-OF",
    "cat > /tmp/s.sh <<EOF\nrm -rf /\nEOF",
  ]) {
    assert.equal(evaluateCommand(command, p).decision, "allow", command);
  }
});

test("a real dangerous command is still gated even when the turn also writes a heredoc", () => {
  const p = operatorPolicy();
  const cmd = ["cat > note.txt <<EOF", "harmless body", "EOF", "git push --force origin main"].join("\n");
  const r = evaluateCommand(cmd, p);
  assert.equal(r.decision, "require_approval");
  assert.equal(r.reason, "force push");
});

test("evaluateCommand surfaces the exact substring that tripped the rule", () => {
  const p = operatorPolicy();
  const r = evaluateCommand("git push --force origin main", p);
  assert.equal(r.decision, "require_approval");
  assert.ok(r.matched?.includes("--force"), `expected matched to include the trigger, got ${r.matched}`);
});

test("scannableCommand strips inert data but preserves executable command substitution", () => {
  assert.ok(
    !/git push --force/.test(scannableCommand(["cat > x <<EOF", "git push --force", "EOF"].join("\n"))),
    "heredoc body stripped",
  );
  assert.ok(!/rm -rf/.test(scannableCommand("echo 'rm -rf /'")), "single-quoted literal stripped");
  assert.ok(
    !/drop table/i.test(scannableCommand('git commit -m "drop table users"')),
    "double-quoted literal stripped",
  );
  assert.ok(
    /rm -rf/.test(scannableCommand('echo "$(rm -rf /)"')),
    "command substitution inside double quotes preserved",
  );
});

test("scannableCommand unquotes bare words so quoting cannot evade word-boundary rules", () => {
  assert.equal(scannableCommand("acmecli 'tool' query_database"), "acmecli tool query_database");
  assert.equal(scannableCommand('acmecli "tool" query_database'), "acmecli tool query_database");
  assert.equal(scannableCommand("git commit -m 'fix stuff'"), "git commit -m ''", "multi-word strings stay stripped");
  assert.equal(scannableCommand("echo 'a;b'"), "echo ''", "shell metachars stay stripped");
  const rule: CommandPolicy = {
    mode: "denylist",
    rules: [{ pattern: "\\bacmecli\\b[^;|&]*\\btool\\s+\\S+", decision: "require_approval" }],
  };
  assert.equal(evaluateCommand("acmecli 'tool' analytics", rule).decision, "require_approval");
  assert.equal(
    evaluateCommand("acmecli me && othercli tool list", rule).decision,
    "allow",
    "the bridge stops at command separators",
  );
});

test("layer rules cannot be bypassed with shell escapes, quote concatenation, ANSI-C words or evaluated payloads", () => {
  const policy: CommandPolicy = { mode: "denylist", rules: [] };
  const layer: CommandRule[] = [{ pattern: "\\bacmecli\\s+tool\\s+query_database\\b", decision: "require_approval" }];
  for (const command of [
    "acmecli tool query_database",
    "acme\\cli tool query_database",
    "acmecli to\\ol query_database",
    "acme''cli tool query_database",
    "bash -c 'acmecli tool query_database'",
    "eval 'acmecli tool query_database'",
    "acmecli $'tool' query_database",
    "acmecli $'to\\x6fl' query_database",
    "acmecli $'to\\u6fl' query_database",
    "acmecli $'to\\U6fl' query_database",
    `printf '%s\\n' 'acmecli tool query_database' | bash`,
  ]) {
    assert.equal(evaluateCommandWithLayer(command, policy, layer).decision, "require_approval", command);
  }
  for (const command of ["echo 'acme\\cli tool query_database'", "printf '%s' 'acme''cli tool query_database'"]) {
    assert.equal(evaluateCommandWithLayer(command, policy, layer).decision, "allow", command);
  }
});

test("shell-evaluated payloads and ANSI-C words cannot bypass command rules", () => {
  const org = operatorPolicy();
  for (const command of [
    "bash -c 'rm -rf /tmp/x'",
    "eval 'git push --force origin main'",
    "sudo bash -lc 'rm -rf /tmp/x'",
    `echo "$(bash -c 'rm -rf /tmp/x')"`,
  ]) {
    assert.equal(evaluateCommand(command, org).decision, "require_approval", command);
  }
  assert.equal(evaluateCommand("bash -c 'echo \"rm -rf /tmp/x\"'", org).decision, "allow");
  assert.equal(evaluateCommand("printf '%s' 'bash -c rm -rf /tmp/x'", org).decision, "allow");
  assert.equal(evaluateCommand("echo $'\\U00110000'", org).decision, "allow");
});

test("literal stdin executed by a shell and simple command variables stay inside the gate", () => {
  const org = operatorPolicy();
  for (const command of [
    `printf 'rm -rf /tmp/x\\n' | bash`,
    `printf 'rm %s\\n' '-rf /tmp/x' | bash -`,
    `echo 'rm -rf /tmp/x' | env bash /dev/stdin`,
    `printf '%s\\n' 'rm -rf /tmp/x' | sudo sh /proc/self/fd/0`,
    `command printf 'rm -rf /tmp/x\\n' | bash`,
    `env printf 'rm -rf /tmp/x\\n' | sh`,
    `builtin printf 'rm -rf /tmp/x\\n' | bash`,
    `env -S "printf 'rm -rf /tmp/x\\n'" | bash`,
    `printf 'rm -rf /tmp/x\\n' | env -S "bash /dev/stdin"`,
    `echo -e 'rm\\x20-rf /tmp/x\\n' | bash`,
    `echo -e '\\u72\\u6d -rf /tmp/x\\n' | bash`,
    `echo -e '\\0162\\0155 -rf /tmp/x\\n' | bash`,
    `printf '%b\\n' '\\0162\\0155 -rf /tmp/x' | bash`,
    `printf '\\U72\\U6d -rf /tmp/x\\n' | bash`,
    `printf 'rm -rf /tmp/x\\n' | stdbuf -oL bash`,
    `bash <<< 'rm -rf /tmp/x'`,
    `bash<<<'rm -rf /tmp/x'`,
    `env sh <<< 'rm -rf /tmp/x'`,
    `r=rm; "$r" -rf /tmp/x`,
    `r=rm; command $r -rf /tmp/x`,
    `r=rm; env $r -rf /tmp/x`,
  ]) {
    assert.equal(evaluateCommand(command, org).decision, "require_approval", command);
  }
  assert.equal(evaluateCommand(`printf 'rm -rf /tmp/x\\n' | cat`, org).decision, "allow");
  assert.equal(evaluateCommand(`printf '%s' 'rm -rf /tmp/x' | bash -c 'cat >/tmp/x'`, org).decision, "allow");
  assert.equal(evaluateCommand(`printf 'rm -rf /tmp/x\\n' || bash`, org).decision, "allow");
  assert.equal(evaluateCommand(`printf 'rm -rf /tmp/x\\n' && bash`, org).decision, "allow");
});

test("allowlist mode denies anything not explicitly allowed", () => {
  const p: CommandPolicy = {
    mode: "allowlist",
    rules: [{ pattern: "^ls\\b", decision: "allow" }],
  };
  assert.equal(evaluateCommand("ls -la", p).decision, "allow");
  assert.equal(evaluateCommand("cat secrets", p).decision, "deny");
});

test("a lower scope cannot downgrade an org allowlist to a denylist", () => {
  const orgAllowlist: CommandPolicy = {
    mode: "allowlist",
    rules: [{ pattern: "^ls\\b", decision: "allow" }],
  };
  const scope: CommandPolicy = { mode: "denylist", rules: [] };
  const composed = composePolicy(orgAllowlist, scope);
  assert.equal(composed.mode, "allowlist");
  assert.equal(evaluateCommand("cat secrets", composed).decision, "deny");
});

test("a lower scope can tighten an org denylist to an allowlist", () => {
  const scope: CommandPolicy = {
    mode: "allowlist",
    rules: [{ pattern: "^ls\\b", decision: "allow" }],
  };
  const composed = composePolicy(operatorPolicy(), scope);
  assert.equal(composed.mode, "allowlist");
  assert.equal(evaluateCommand("cat secrets", composed).decision, "deny");
});

test("an invalid stored rule is skipped (any decision) — one stale pattern never locks a scope", () => {
  const p: CommandPolicy = {
    mode: "denylist",
    rules: [
      { pattern: "(", decision: "deny", reason: "broken" },
      { pattern: "\\bcurl\\b", decision: "deny", reason: "still enforced" },
    ],
  };
  assert.equal(evaluateCommand("echo hello", p).decision, "allow", "unrelated commands keep working");
  assert.equal(evaluateCommand("curl http://x", p).decision, "deny", "valid sibling rules still bind");

  const approval: CommandPolicy = {
    mode: "denylist",
    rules: [{ pattern: "(", decision: "require_approval" }],
  };
  assert.equal(evaluateCommand("echo hello", approval).decision, "allow");
});

test("evaluateCommandWithLayer: layer rules apply only where the scope policy is silent", () => {
  const layer: CommandRule[] = [
    { pattern: "\\bkubectl\\b", decision: "require_approval", reason: "layer: kubectl" },
    { pattern: "\\bhelm\\b", decision: "deny", reason: "layer: helm" },
  ];
  const dflt: CommandPolicy = { mode: "denylist", rules: [] };
  assert.equal(evaluateCommandWithLayer("kubectl get pods", dflt, layer).decision, "require_approval");
  assert.equal(evaluateCommandWithLayer("helm install x", dflt, layer).decision, "deny");
  assert.equal(evaluateCommandWithLayer("echo hi", dflt, layer).decision, "allow");
});

test("evaluateCommandWithLayer: a scope decision is final; the layer never widens it", () => {
  const layer: CommandRule[] = [{ pattern: "\\bkubectl\\b", decision: "require_approval" }];
  const allowlist: CommandPolicy = { mode: "allowlist", rules: [{ pattern: "^ls\\b", decision: "allow" }] };
  assert.equal(evaluateCommandWithLayer("kubectl get pods", allowlist, layer).decision, "deny");

  const scope: CommandPolicy = {
    mode: "denylist",
    rules: [{ pattern: "\\bdeploy\\b", decision: "require_approval", reason: "scope: deploy" }],
  };
  const denyLayer: CommandRule[] = [{ pattern: "\\bdeploy\\b", decision: "deny", reason: "layer: deploy" }];
  const r = evaluateCommandWithLayer("deploy prod", scope, denyLayer);
  assert.equal(r.decision, "require_approval");
  assert.equal(r.reason, "scope: deploy");

  const carve: CommandPolicy = { mode: "denylist", rules: [{ pattern: "kubectl get", decision: "allow" }] };
  assert.equal(evaluateCommandWithLayer("kubectl get pods", carve, layer).decision, "allow");
});

test("evaluateCommandWithLayer with no layer rules matches evaluateCommand", () => {
  const p = operatorPolicy();
  assert.deepEqual(
    evaluateCommandWithLayer("git push --force origin main", p, []),
    evaluateCommand("git push --force origin main", p),
  );
});

test("parseCommandPolicy accepts a valid policy and normalizes it", () => {
  const parsed = parseCommandPolicy({
    mode: "denylist",
    rules: [{ pattern: "^curl\\b", decision: "require_approval", reason: "network" }],
  });
  assert.ok("policy" in parsed);
  assert.equal(parsed.policy.mode, "denylist");
  assert.equal(parsed.policy.rules.length, 1);
});

test("parseCommandPolicy rejects malformed input", () => {
  const cases: Array<[unknown, RegExp]> = [
    [null, /must be an object/],
    [{ mode: "blocklist", rules: [] }, /mode must be/],
    [{ mode: "denylist" }, /rules must be an array/],
    [{ mode: "denylist", rules: [{ pattern: "", decision: "deny" }] }, /pattern must be a non-empty string/],
    [{ mode: "denylist", rules: [{ pattern: "(", decision: "deny" }] }, /not a valid regex/],
    [{ mode: "denylist", rules: [{ pattern: "x", decision: "block" }] }, /decision must be/],
    [{ mode: "denylist", rules: [{ pattern: "x", decision: "deny", reason: 5 }] }, /reason must be a string/],
  ];
  for (const [input, msg] of cases) {
    const parsed = parseCommandPolicy(input);
    assert.ok("error" in parsed, `expected error for ${JSON.stringify(input)}`);
    assert.match(parsed.error, msg);
  }
});

test("parseCommandPolicy rejects regexes with catastrophic repetition", () => {
  for (const pattern of ["(a+)+$", "(a|aa)+$", "(.*)*$", "((a+))+$", "((a|aa))+$", "(?:(a+))+$", "(a(b|bb))+$"]) {
    const parsed = parseCommandPolicy({ mode: "denylist", rules: [{ pattern, decision: "deny" }] });
    assert.ok("error" in parsed, pattern);
  }
});

test("a heredoc fed to a non-interpreter command (cat, gh) is data, not gated", () => {
  const policy = operatorPolicy();
  const prBody = [
    `gh pr create --title x --body "$(cat <<'EOF'`,
    "Extract SQL payloads safely; previously DROP TABLE users in payloads broke parsing.",
    "EOF",
    ')"',
  ].join("\n");
  assert.equal(evaluateCommand(prBody, policy).decision, "allow");
  const piped = ["cat <<'EOF' | gh pr create --body-file -", "fixes DROP TABLE handling", "EOF"].join("\n");
  assert.equal(evaluateCommand(piped, policy).decision, "allow");
});

test("a heredoc fed to a SQL client or interpreter stays gated", () => {
  const policy = operatorPolicy();
  const sql = ["psql mydb <<EOF", "drop table users;", "EOF"].join("\n");
  assert.equal(evaluateCommand(sql, policy).decision, "require_approval");
});

test("an unquoted heredoc's command substitutions still execute and stay gated", () => {
  const policy = operatorPolicy();
  const sneaky = ["cat <<EOF | gh pr create --body-file -", "hello $(rm -rf /tmp/x)", "EOF"].join("\n");
  assert.equal(evaluateCommand(sneaky, policy).decision, "require_approval");
});

test("destructive SQL handed to a SQL client fires the configured rule (public #49)", () => {
  const p = operatorPolicy();
  for (const cmd of [
    'psql -c "DROP TABLE users"',
    "psql --command='drop table users'",
    'psql -d app -c "TRUNCATE TABLE events"',
    'mysql -u root -e "DROP TABLE users"',
    "mariadb --execute='truncate table logs'",
    'sqlite3 app.db "DROP TABLE users"',
    'duckdb data.db -c "drop table t"',
    '/usr/bin/psql -c "DROP TABLE users"',
    'echo "DROP TABLE users" | psql app',
    'printf "TRUNCATE TABLE x" | mysql app',
  ]) {
    const r = evaluateCommand(cmd, p);
    assert.equal(r.decision, "require_approval", `expected gate on: ${cmd}`);
    assert.equal(r.reason, "destructive SQL", `wrong reason on: ${cmd}`);
  }
});

test("SQL-looking text that is only data still passes (no false positives)", () => {
  const p = operatorPolicy();
  for (const cmd of [
    'git commit -m "drop table users"',
    'echo "DROP TABLE users"',
    'grep -r "TRUNCATE TABLE" src/',
    'psql -c "SELECT * FROM users"',
    "sqlite3 app.db '.tables'",
    'rg "drop table" --type sql',
  ]) {
    assert.equal(evaluateCommand(cmd, p).decision, "allow", `false positive on: ${cmd}`);
  }
});
