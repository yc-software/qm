import type { DirectoryStore } from "../../src/directory/directory-store.ts";
import assert from "node:assert/strict";
import type { App } from "../../src/api/app-types.ts";
import type { SlackCoreClient } from "../../src/api/slack-core-client.ts";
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

export async function seedMembers(target: App, ...args: Parameters<App["upsertDirectory"]>) {
  assert.equal(await target.upsertDirectory(...args), true);
}

export async function seedChannels(target: App, ...args: Parameters<App["upsertChannels"]>) {
  assert.equal(await target.upsertChannels(...args), true);
}

export async function seedGroups(target: App, ...args: Parameters<App["upsertGroups"]>) {
  assert.equal(await target.upsertGroups(...args), true);
}

export async function storeMembers(target: DirectoryStore, ...args: Parameters<DirectoryStore["replace"]>) {
  assert.equal(await target.replace(...args), true);
}

export async function storeChannels(target: DirectoryStore, ...args: Parameters<DirectoryStore["replaceChannels"]>) {
  assert.equal(await target.replaceChannels(...args), true);
}

export async function storeGroups(target: DirectoryStore, ...args: Parameters<DirectoryStore["replaceGroups"]>) {
  assert.equal(await target.replaceGroups(...args), true);
}

export async function pushIntoStore(store: DirectoryStore, body: Parameters<SlackCoreClient["pushDirectory"]>[0]) {
  const members = body.members ? await store.replace(body.members, body.membersSyncedAt) : true;
  const channels = body.channels
    ? await store.replaceChannels(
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
        body.groupMembers,
        body.groupsSyncedAt,
        body.groupIds,
        body.groupRosterIds,
        body.groupObservedIds,
      )
    : true;
  return members && channels && groups;
}
