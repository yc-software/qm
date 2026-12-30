import "../support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../support/build-app.ts";
import { testConfig } from "../support/test-config.ts";
import { projectScopeId } from "../../src/projects/project-store.ts";

// Invariant (access/read-paths-agree): for a managed-project session, the three web read paths
// — getSessionForViewer (by id), listSessions (listing) and searchSessions (search) — admit
// exactly the same viewers, namely participant-row ∧ current project member. Checked
// exhaustively over every combination of the two facts, including the "stale participant row"
// state that only arises if roster reconciliation is skipped.
for (const participant of [false, true]) {
  for (const member of [false, true]) {
    test(`read paths agree: participant=${participant} member=${member}`, async () => {
      const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "inv-access-agree-")) }));
      await built.app.upsertDirectory([
        { principalId: "owner", displayName: "Owner", type: "internal" },
        { principalId: "viewer", displayName: "Viewer", type: "internal" },
      ]);
      const project = await built.projects.create({ name: "Cohort", ownerId: "owner" });
      if (member) assert.equal((await built.app.addProjectMember(project.id, "owner", "viewer")).status, "ok");
      const s = await built.sessions.getOrCreateByThread("web:owner:p1", "group", projectScopeId(project.id));
      await built.sessions.addParticipant(s.id, "owner");
      await built.sessions.updateTitle(s.id, "Quokkaplan review");
      await built.sessions.append(
        { sessionId: s.id },
        { kind: "UserMessage", text: "quokkaplan budget", body: { name: "owner" } },
      );
      if (participant) await built.sessions.addParticipant(s.id, "viewer");
      else await built.sessions.removeParticipant(s.id, "viewer");

      const viewer = { actorId: "viewer" };
      const byId = !!(await built.app.getSessionForViewer(s.id, viewer));
      const listed = (await built.app.listSessions(viewer)).some((x) => x.id === s.id);
      const searched = (await built.app.searchSessions(viewer, "quokkaplan")).some((h) => h.sessionId === s.id);
      const expected = participant && member;
      assert.deepEqual({ byId, listed, searched }, { byId: expected, listed: expected, searched: expected });
    });
  }
}
