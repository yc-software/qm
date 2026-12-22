import { testTenant } from "./test-tenant.ts";
import assert from "node:assert/strict";
import type { DirectoryStore } from "../../src/directory/directory-store.ts";

export async function directoryObservationCases(store: DirectoryStore): Promise<void> {
  const room = { channelId: "C_OBS", name: "room", isPrivate: true };
  const other = { channelId: "C_OTHER", name: "other", isPrivate: true };
  const member = { channelId: room.channelId, principalId: "U_ONE" };
  const patch = (at: number) => store.replaceChannels(testTenant, [room], [member], at, [room.channelId], [], true);
  await store.replaceChannels(testTenant, [other], [], 100);
  assert.equal(await patch(300), true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), true);
  assert.equal(await store.channelPrivacy(other.channelId), true);
  assert.equal(await store.replaceChannels(testTenant, [other], [], 200), true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), true);
  assert.equal(await store.replaceChannels(testTenant, [other], [], 400), true);
  assert.equal(await store.channelPrivacy(room.channelId), undefined);
  assert.equal(await patch(350), false);
  assert.equal(await store.channelPrivacy(room.channelId), undefined);
  assert.equal(await patch(500), true);
  assert.equal(await patch(450), true);
  assert.equal(await store.replaceChannels(testTenant, [room, other], [], 475, [], [member]), true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), true);
  assert.equal(await store.replaceChannels(testTenant, [room, other], [], 600, [], [member]), true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), false);
  assert.equal(await patch(550), true);
  assert.equal(await patch(600), true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), false);
  assert.equal(await patch(650), true);
  assert.equal(await patch(650), true);
  assert.equal(await store.replaceChannels(testTenant, [room, other], [], 650, [], [member]), true);
  assert.equal(await store.channelMember(room.channelId, member.principalId), false);
  assert.equal(await patch(650), true);
  assert.equal(await patch(675), true);
  assert.equal(await store.replaceChannels(testTenant, [other], [], 660), true);
  assert.equal(await store.channelMember(room.channelId, member.principalId), true);
  assert.equal(await store.replaceChannels(testTenant, [other], [], 700), true);
  assert.equal(await store.channelPrivacy(room.channelId), undefined);
  assert.equal(await patch(800), true);
  assert.equal(await store.replaceChannels(testTenant, [room, other], []), true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), false);
  assert.equal(await patch(900), true);
  assert.equal(await store.replaceChannels(testTenant, [], []), true);
  assert.equal(await store.channelPrivacy(room.channelId), undefined);
  await store.replaceChannels(testTenant, [room, other], [member], 1000);
  await store.replaceChannels(testTenant, [other], [], 1100, [room.channelId], [member], true);
  assert.equal(await store.channelMembership(room.channelId, member.principalId), true);
  await store.replaceChannels(
    testTenant,
    [other],
    [{ ...member, principalId: "U_TWO" }],
    1200,
    [room.channelId],
    [],
    true,
  );
  assert.equal(await store.channelMembership(room.channelId, "U_TWO"), false);
  await store.replaceChannels(testTenant, [room, other], undefined, 1300);
  await store.replaceChannels(
    testTenant,
    [room],
    [{ ...member, principalId: "U_TWO" }],
    1250,
    [room.channelId],
    [],
    true,
  );
  assert.equal(await store.channelMembership(room.channelId, "U_TWO"), true);
  await store.replaceChannels(testTenant, [room], [], 1400, []);
  await store.replaceChannels(testTenant, [room], [], 1500, []);
  await patch(1450);
  assert.deepEqual(await store.channelMemberIds(room.channelId), []);
  await store.replaceChannels(testTenant, [{ ...room, isPrivate: false }], [member], 1600);
  await store.replaceChannels(testTenant, [room], undefined, 1800);
  await store.replaceChannels(testTenant, [{ ...room, isPrivate: false }], [member], 1700, [room.channelId], [], true);
  assert.equal(await store.channelPrivacy(room.channelId), true);
}
