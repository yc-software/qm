#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

function report(status, details = {}) {
  console.log(JSON.stringify({ status, ...details }));
}

function stop(status, exitCode = 1, details = {}) {
  report(status, { ...details, exitCode });
  process.exit(exitCode);
}

let options;
try {
  options = parseArgs({
    options: {
      queue: { type: "boolean" },
      ...Object.fromEntries(
        [
          "credential",
          "repo",
          "pr",
          "head",
          "timeout-ms",
          "poll-ms",
          "request-timeout-ms",
          "max-retries",
          "backoff-ms",
          "max-backoff-ms",
        ].map((name) => [name, { type: "string" }]),
      ),
    },
  }).values;
  if (
    (options.queue && !options.credential) ||
    (options.credential !== undefined && !options.credential.trim()) ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo ?? "") ||
    !/^[1-9]\d*$/.test(options.pr ?? "") ||
    !/^[a-fA-F0-9]{40}$/.test(options.head ?? "")
  ) {
    throw new Error("invalid target");
  }
} catch {
  stop("invalid_arguments", 2);
}

function integer(name, fallback, minimum = 1) {
  const value = options[name] === undefined ? fallback : Number(options[name]);
  if (!Number.isSafeInteger(value) || value < minimum || value > 2147483647) {
    stop("invalid_arguments", 2, { option: name });
  }
  return value;
}

const timeoutMs = integer("timeout-ms", 1800000);
const pollMs = integer("poll-ms", 15000);
const requestTimeoutMs = integer("request-timeout-ms", 30000);
const maxRetries = integer("max-retries", 5, 0);
const backoffMs = integer("backoff-ms", 1000);
const maxBackoffMs = integer("max-backoff-ms", 15000);
const deadline = performance.now() + timeoutMs;
const expectedHead = options.head.toLowerCase();
let retries = 0;

function remaining() {
  const left = Math.floor(deadline - performance.now());
  if (left <= 0) stop("deadline_exceeded", 124);
  return left;
}

async function pause(ms) {
  await sleep(Math.min(ms, remaining()));
  remaining();
}

function classify(result) {
  const text = result.stderr ?? "";
  if (/\bHTTP\s*429\b|API rate limit exceeded|secondary rate limit|abuse detection/i.test(text)) return "rate_limited";
  if (
    result.status === 4 ||
    /\bHTTP\s*(?:401|403)\b|\b(?:unauthorized|forbidden|authentication failed|bad credentials|requires authentication|not logged in)\b|gh auth login|resource not accessible|could not resolve to a repository/i.test(
      text,
    )
  )
    return "auth_error";
  if (
    result.error?.code === "ETIMEDOUT" ||
    /TLS handshake timeout|\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|connection reset|connection refused|network is unreachable|network error|error connecting to|could not resolve host|no such host|socket hang up|Client\.Timeout exceeded|i\/o timeout|context deadline exceeded|request timed out|connection timed out|temporary failure in name resolution|unexpected EOF|\bHTTP\s*5\d\d\b|\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i.test(
      text,
    )
  )
    return "transport_error";
  return "unknown_error";
}

const checksQuery = `commits(last:1) { nodes { commit { oid statusCheckRollup {
  state contexts { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } }
} } } }`;

function brokerFailure(status, type, message) {
  const details = { httpStatus: status, type, message };
  if (status === 429 || type === "RATE_LIMITED") return { category: "rate_limited", details };
  if (status === 401 || status === 403) return { category: "auth_error", details };
  if (
    status >= 500 ||
    [
      "TimeoutError",
      "ETIMEDOUT",
      "ECONNRESET",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(type)
  )
    return { category: "transport_error", details };
  return { category: "unknown_error", details };
}

async function broker(operation) {
  if (!process.env.AGENT_CREDENTIAL_TOKEN || !process.env.AGENT_API_URL) stop("auth_error", 1, { operation });
  const [owner, repo] = options.repo.split("/");
  const variables = { owner, repo, number: integer("pr") };
  const query = `query($owner:String!, $repo:String!, $number:Int!) {
    repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
      headRefOid ${operation === "checks" ? checksQuery : ""}
    } }
  }`;
  const request =
    operation === "queue"
      ? {
          method: "GET",
          url: `https://api.github.com/repos/${options.repo}/pulls/${options.pr}/merge`,
          mergeStatusFor: expectedHead,
        }
      : {
          method: "POST",
          url: "https://api.github.com/graphql",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query, variables }),
        };
  try {
    const response = await fetch(`${process.env.AGENT_API_URL}/v1/credentials/broker`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remaining())),
      headers: { "x-agent-capability": process.env.AGENT_CREDENTIAL_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ credential: options.credential, ...request }),
    });
    const reply = await response.json().catch((error) => ({ error: error.name, message: error.message }));
    if (!response.ok || reply.error) return brokerFailure(response.status, reply.error, reply.message);
    const { status, body } = reply;
    if (status !== 200) {
      let message = body;
      try {
        message = JSON.parse(body)?.message ?? body;
      } catch {
        message = String(body);
      }
      if (status === 403 && String(message).toLowerCase().includes("rate limit"))
        return brokerFailure(status, "RATE_LIMITED", message);
      return brokerFailure(status, "upstream", message);
    }
    const value = JSON.parse(body);
    if (value.errors !== undefined) {
      const error = value.errors?.[0];
      return brokerFailure(status, error?.type, error?.message);
    }
    return { value: operation === "queue" ? value : value.data?.repository?.pullRequest, exitCode: 0 };
  } catch (error) {
    return brokerFailure(undefined, error.cause?.code ?? error.name, error.message);
  }
}

function gh(operation) {
  const fields = operation === "view" ? "headRefOid" : "bucket,name";
  const result = spawnSync("gh", ["pr", operation, options.pr, "--repo", options.repo, "--json", fields], {
    encoding: "utf8",
    timeout: Math.min(requestTimeoutMs, remaining()),
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "", DEBUG: "" },
  });
  remaining();
  const documentedCheckExit = operation === "checks" && (result.status === 1 || result.status === 8);
  if (!result.error && !result.signal && (result.status === 0 || documentedCheckExit)) {
    try {
      const value = JSON.parse(result.stdout);
      if (
        result.status === 0 ||
        (Array.isArray(value) &&
          value.length > 0 &&
          value.every((check) => check && typeof check.name === "string" && typeof check.bucket === "string") &&
          (result.status === 1
            ? value.some((check) => check.bucket === "fail")
            : value.some((check) => check.bucket === "pending")))
      ) {
        return { value, exitCode: result.status };
      }
    } catch {
      if (result.status === 0) stop("unknown_error", 1, { operation, reason: "invalid_json" });
    }
  }
  return result;
}

async function snapshot(operation) {
  for (;;) {
    const result = options.credential ? await broker(operation) : gh(operation);
    remaining();
    if (result.exitCode !== undefined) return result;
    const category = result.category ?? classify(result);
    const code = result.status || 1;
    const details = { operation, ...(result.details ?? { ghExitCode: result.status ?? 1 }) };
    if (category !== "transport_error") stop(category, code, details);
    if (retries >= maxRetries) stop("retries_exhausted", code, { ...details, category, retries });
    retries += 1;
    const delayMs = Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(retries - 1, 30));
    report("retrying", { ...details, category, retry: retries, delayMs });
    await pause(delayMs);
  }
}

function verifyHead(value) {
  if (!value || typeof value.headRefOid !== "string" || !/^[a-fA-F0-9]{40}$/.test(value.headRefOid))
    stop("unknown_error", 1, { operation: "view", reason: "invalid_head" });
  if (value.headRefOid.toLowerCase() !== expectedHead) stop("head_changed", 1);
}

function rollupCounts(value) {
  verifyHead(value);
  const commit = value.commits?.nodes?.[0]?.commit;
  verifyHead({ headRefOid: commit?.oid });
  const rollup = commit.statusCheckRollup;
  if (!rollup?.contexts?.totalCount) stop("blocked", 1, { reason: "empty_checks" });
  const { totalCount, checkRunCountsByState, statusContextCountsByState } = rollup.contexts;
  const groups = [checkRunCountsByState, statusContextCountsByState];
  if (!groups.every(Array.isArray)) stop("unknown_error", 1, { reason: "invalid_counts" });
  const counts = groups.flat().filter((row) => row?.count !== 0);
  if (
    !counts.every((row) => typeof row?.state === "string" && Number.isSafeInteger(row.count) && row.count > 0) ||
    counts.reduce((sum, row) => sum + row.count, 0) !== totalCount
  )
    stop("unknown_error", 1, { reason: "invalid_counts" });
  const buckets = { pass: 0, fail: 0, pending: 0, skipping: 0, cancel: 0 };
  for (const { state, count } of counts) {
    if (state === "SUCCESS") buckets.pass += count;
    else if (state === "SKIPPED") buckets.skipping += count;
    else if (state === "CANCELLED") buckets.cancel += count;
    else if (["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "EXPECTED"].includes(state)) buckets.pending += count;
    else buckets.fail += count;
  }
  if (buckets.pass === totalCount && rollup.state !== "SUCCESS")
    stop("blocked", 1, { reason: "inconsistent_rollup", state: rollup.state, counts });
  return buckets;
}

let lastProgress;
function progress(status, details) {
  const current = JSON.stringify({ status, ...details });
  if (current !== lastProgress) report(status, details);
  lastProgress = current;
}

while (options.queue) {
  const { value } = await snapshot("queue");
  verifyHead({ headRefOid: value?.head });
  if (value.state === "merged" && value.merged === true) stop("merged", 0, { head: expectedHead });
  if (value.merged !== false || !["not_queued", "closed", "queued"].includes(value.state))
    stop("unknown_error", 1, { operation: "queue" });
  if (value.state !== "queued") stop(value.state);
  progress("queued", { head: expectedHead });
  await pause(pollMs);
}

function cliCounts(checks, exitCode) {
  if (
    !Array.isArray(checks) ||
    !checks.every(
      (check) =>
        check &&
        typeof check.name === "string" &&
        ["pass", "fail", "pending", "skipping", "cancel"].includes(check.bucket),
    )
  )
    stop("unknown_error", exitCode || 1, { operation: "checks", reason: "invalid_checks" });
  if (checks.length === 0) stop("blocked", 1, { reason: "empty_checks" });
  return Object.fromEntries(
    ["pass", "fail", "pending", "skipping", "cancel"].map((bucket) => [
      bucket,
      checks.filter((check) => check.bucket === bucket).length,
    ]),
  );
}

for (;;) {
  if (!options.credential) verifyHead((await snapshot("view")).value);
  const { value, exitCode } = await snapshot("checks");
  const counts = options.credential ? rollupCounts(value) : cliCounts(value, exitCode);
  if (counts.fail) stop("failed", exitCode || 1, { counts });
  if (counts.pending) {
    if (options.credential) progress("pending", { counts });
    else report("pending", { counts });
    await pause(pollMs);
    continue;
  }
  if (counts.skipping || counts.cancel) stop("blocked", 1, { reason: "non_passing_checks", counts });
  verifyHead((await snapshot("view")).value);
  remaining();
  stop("success", 0, { head: expectedHead, counts });
}
