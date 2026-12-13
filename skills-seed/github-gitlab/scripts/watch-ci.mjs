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

const [owner, repo] = options.repo.split("/");
const variables = { owner, repo, number: integer("pr") };
const checksQuery = `commits(last:1) { nodes { commit { oid statusCheckRollup {
  state contexts(first:100) { pageInfo { hasNextPage } nodes {
    ... on CheckRun { name status conclusion isRequired(pullRequestNumber:$number) }
    ... on StatusContext { name:context state isRequired(pullRequestNumber:$number) }
  } }
} } } }`;

async function broker(operation) {
  if (!process.env.AGENT_CREDENTIAL_TOKEN || !process.env.AGENT_API_URL) stop("auth_error", 1, { operation });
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
    if (!response.ok) return { brokerStatus: response.status, stderr: `HTTP ${response.status}` };
    const { status, body } = await response.json();
    if (status !== 200) return { upstreamStatus: status, stderr: `HTTP ${status} ${status === 403 ? body : ""}` };
    const value = JSON.parse(body);
    if (value.errors !== undefined)
      return { stderr: value.errors?.[0]?.type === "RATE_LIMITED" ? "HTTP 429" : value.errors?.[0]?.message };
    return { value: operation === "queue" ? value : value.data?.repository?.pullRequest, exitCode: 0 };
  } catch (error) {
    return { stderr: error.name === "TimeoutError" ? "ETIMEDOUT" : error.cause?.code };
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
    const category = classify(result);
    const code = result.status || 1;
    const details = options.credential
      ? { operation, brokerStatus: result.brokerStatus, upstreamStatus: result.upstreamStatus }
      : { operation, ghExitCode: result.status ?? 1 };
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

function bucket(check) {
  if (typeof check?.isRequired !== "boolean") return;
  if (check.state !== undefined) {
    if (["EXPECTED", "PENDING"].includes(check.state)) return "pending";
    if (["ERROR", "FAILURE"].includes(check.state)) return "fail";
    if (check.state === "SUCCESS") return "pass";
  } else if (check.status === "COMPLETED") {
    if (check.conclusion === "SUCCESS") return "pass";
    if (check.conclusion === "CANCELLED") return "cancel";
    if (check.conclusion === "SKIPPED") return "skipping";
    if (["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "NEUTRAL"].includes(check.conclusion))
      return "fail";
  } else if (
    ["EXPECTED", "QUEUED", "PENDING", "IN_PROGRESS", "REQUESTED", "WAITING"].includes(check.status) &&
    check.conclusion === null
  )
    return "pending";
}

while (options.queue) {
  const { value } = await snapshot("queue");
  verifyHead({ headRefOid: value?.head });
  if (value.state === "merged" && value.merged === true) stop("merged", 0, { head: expectedHead });
  if (value.merged !== false || !["not_queued", "closed", "queued"].includes(value.state))
    stop("unknown_error", 1, { operation: "queue" });
  if (value.state !== "queued") stop(value.state);
  report("queued", { head: expectedHead });
  await pause(pollMs);
}

for (;;) {
  if (!options.credential) verifyHead((await snapshot("view")).value);
  const { value, exitCode } = await snapshot("checks");
  let checks = value;
  let rollup;
  if (options.credential) {
    verifyHead(value);
    const commit = value.commits?.nodes?.[0]?.commit;
    verifyHead({ headRefOid: commit?.oid });
    rollup = commit.statusCheckRollup;
    if (rollup === null) stop("blocked", 1, { reason: "empty_checks" });
    if (rollup?.contexts?.pageInfo?.hasNextPage !== false || !Array.isArray(rollup.contexts.nodes))
      stop("blocked", 1, { reason: "incomplete_checks" });
    checks = rollup.contexts.nodes.map((check) => ({ ...check, bucket: bucket(check) }));
  }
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
  const counts = Object.fromEntries(
    ["pass", "fail", "pending", "skipping", "cancel"].map((bucket) => [
      bucket,
      checks.filter((check) => check.bucket === bucket).length,
    ]),
  );
  if (counts.fail) stop("failed", exitCode || 1, { counts });
  if (counts.pending || rollup?.state === "PENDING" || rollup?.state === "EXPECTED") {
    report("pending", { counts });
    await pause(pollMs);
    continue;
  }
  if (
    counts.cancel ||
    !counts.pass ||
    checks.some((check) => check.bucket === "skipping" && (!options.credential || check.isRequired !== false)) ||
    (options.credential && rollup.state !== "SUCCESS")
  )
    stop("blocked", 1, { reason: "non_passing_checks", counts });
  verifyHead((await snapshot("view")).value);
  remaining();
  if (counts.skipping) stop("optional_skips", 1, { head: expectedHead, counts });
  stop("success", 0, { head: expectedHead, counts });
}
