import assert from "node:assert/strict";
import type { App } from "../../src/api/app-types.ts";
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
