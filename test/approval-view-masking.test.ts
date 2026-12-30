import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalView } from "../src/core/orchestrator/approvals.ts";
import { approvalCallText } from "../src/agent/agent-tools/wrappers.ts";
import { GITHUB_TOKEN_PREFIXES, maskSecretLiterals } from "../plugins/chassis/src/redact-secrets.ts";

const token = "gho_" + "Xq7Lm2Pz9Rt4Vw8Ky3Nb6Hc1Jd5Fg0Sa2Ue7";
const id = "run_8f3k2m9q4x7z1v6b5n0c3d8e2f7g4h1j";
const uuid = "79ef6ac8-10a3-4415-83e7-0cebcd2b90a4";

test("an approval card masks token-shaped values and shows env refs, uuids and long ids as written", () => {
  const view = approvalView("cmd_1", {
    sessionId: "s1",
    createdAt: 0,
    command: `git push https://x:${token}@github.com/a/b.git && GH_TOKEN=$GH_TOKEN gh run view ${id} --password hunter2 && curl -H "x-api-key: $KEY" -H 'Authorization: Bearer ${token}' -X DELETE https://api.github.com/repos/a/b`,
    summary: `Push using ${token}`,
    call: { tool: "sandbox", input: { sandbox_id: uuid, run: id, header: `Authorization: Bearer ${token}` } },
  });
  assert.equal(
    view.command,
    `git push https://x:[redacted]@github.com/a/b.git && GH_TOKEN=$GH_TOKEN gh run view ${id} --password <redacted> && curl -H "x-api-key: $KEY" -H 'Authorization: [redacted]' -X DELETE https://api.github.com/repos/a/b`,
  );
  assert.equal(view.summary, "Push using [redacted]");
  assert.deepEqual(view.call?.input, { sandbox_id: uuid, run: id, header: "Authorization: [redacted]" });
  assert.equal(
    approvalCallText("sandbox", { sandbox_id: uuid, run: id, key: token }),
    `sandbox {"key":"[redacted]","run":"${id}","sandbox_id":"${uuid}"}`,
  );
  for (const prefix of GITHUB_TOKEN_PREFIXES) assert.equal(maskSecretLiterals(`${prefix}Xq7Lm2Pz9R`), "[redacted]");
});
