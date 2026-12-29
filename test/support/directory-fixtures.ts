import type { SlackCoreClient } from "../../src/api/slack-core-client.ts";
import { testTenant } from "./test-tenant.ts";
import type { DirectoryStore } from "../../src/directory/directory-store.ts";
import assert from "node:assert/strict";
import type { App } from "../../src/api/app-types.ts";
type SnapshotArgs<Method> = Method extends (tenant: typeof testTenant, ...args: infer Args) => unknown ? Args : never;

export const testMember = (principalId: string, displayName = principalId) => ({
  principalId,
  displayName,
  type: "internal" as const,
});
export const testChannel = (channelId: string, name: string) => ({ channelId, name });
export const privateRoom = (channelId: string, name: string) => ({ channelId, name, isPrivate: true });
export const publicRoom = (channelId: string, name: string) => ({ channelId, name, isPrivate: false });
export const channelPair = (channelId: string, principalId: string) => ({ channelId, principalId });
export const groupPair = (groupId: string, principalId: string) => ({ groupId, principalId });

export async function seedMembers(target: App, ...args: SnapshotArgs<App["upsertDirectory"]>) {
  assert.equal(await target.upsertDirectory(testTenant, ...args), true);
}

export async function seedChannels(target: App, ...args: SnapshotArgs<App["upsertChannels"]>) {
  assert.equal(await target.upsertChannels(testTenant, ...args), true);
}

export async function seedGroups(target: App, ...args: SnapshotArgs<App["upsertGroups"]>) {
  assert.equal(await target.upsertGroups(testTenant, ...args), true);
}

export async function storeMembers(target: DirectoryStore, ...args: SnapshotArgs<DirectoryStore["replace"]>) {
  assert.equal(await target.replace(testTenant, ...args), true);
}

export async function storeChannels(target: DirectoryStore, ...args: SnapshotArgs<DirectoryStore["replaceChannels"]>) {
  assert.equal(await target.replaceChannels(testTenant, ...args), true);
}

export async function storeGroups(target: DirectoryStore, ...args: SnapshotArgs<DirectoryStore["replaceGroups"]>) {
  assert.equal(await target.replaceGroups(testTenant, ...args), true);
}

export async function pushIntoStore(
  store: DirectoryStore,
  body: Parameters<SlackCoreClient["pushDirectory"]>[0],
  tenant: typeof testTenant,
) {
  const members = body.members ? await store.replace(tenant, body.members, body.membersSyncedAt) : true;
  const channels = body.channels
    ? await store.replaceChannels(
        tenant,
        body.channels,
        body.channelMembers,
        body.channelsSyncedAt,
        body.channelRosterIds,
        body.channelRevocations,
        body.partialChannels,
      )
    : true;
  const groups = body.groupMembers
    ? await store.replaceGroups(
        tenant,
        body.groupMembers,
        body.groupsSyncedAt,
        body.groupIds,
        body.groupRosterIds,
        body.groupObservedIds,
      )
    : true;
  return members && channels && groups;
}
