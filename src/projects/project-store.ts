import { randomUUID } from "node:crypto";
import { orgId as configOrgId } from "../config.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { scopeId, type ScopeId } from "../types.ts";
import { personKey, samePerson } from "../directory/person.ts";
import { createKeyedQueue } from "../util/async.ts";

export const PROJECT_GROUP_PREFIX = "web-project-";

interface ProjectSlackChannel {
  channelId: string;
  channelName: string;
  linkedBy: string;
  linkedAt: number;
}

export interface Project {
  id: string;
  orgId: string;
  name: string;
  ownerId: string;
  memberIds: string[];
  channelMemberIds?: string[];
  slackChannel?: ProjectSlackChannel;
  icon?: ProjectIcon;
  createdAt: number;
  updatedAt: number;
}

type ProjectMutation =
  | { status: "ok"; project: Project; changed: boolean }
  | { status: "not_found" | "forbidden" | "invalid_member" | "invalid_name" | "invalid_icon" };

type ProjectMutationEffect = (result: Extract<ProjectMutation, { status: "ok" }>, previous?: Project) => Promise<void>;

export interface ProjectStore {
  create(input: { name: string; ownerId: string }): Promise<Project>;
  get(id: string): Promise<Project | null>;
  listForMember(principalId: string, ids?: readonly string[]): Promise<Project[]>;
  addMember(id: string, actorId: string, memberId: string, effect?: ProjectMutationEffect): Promise<ProjectMutation>;
  removeMember(id: string, actorId: string, memberId: string, effect?: ProjectMutationEffect): Promise<ProjectMutation>;
  rename(id: string, ownerId: string, name: string, effect?: ProjectMutationEffect): Promise<ProjectMutation>;
  setIcon(
    id: string,
    actorId: string,
    icon: ProjectIcon | null,
    effect?: ProjectMutationEffect,
  ): Promise<ProjectMutation>;
  setSlackChannel(
    id: string,
    actorId: string,
    link: { channelId: string; channelName: string } | null,
    effect?: ProjectMutationEffect,
  ): Promise<ProjectMutation>;
  syncChannelMembers(
    id: string,
    memberIds: readonly string[],
    channelName?: string,
    effect?: ProjectMutationEffect,
    expectedChannelId?: string,
  ): Promise<ProjectMutation>;
  listLinked(): Promise<Project[]>;
  slackChannel(groupRef: string): Promise<ProjectSlackChannel | undefined>;
  recognizes(groupRef: string): boolean;
  membership(groupRef: string, principalId: string): Promise<boolean | undefined>;
  rostersMany(groupRefs: readonly string[]): Promise<Map<string, { members: string[]; version: string }>>;
  members(groupRef: string): Promise<string[] | undefined>;
  roster(groupRef: string): Promise<{ members: string[]; version: string } | undefined>;
  version(groupRef: string): Promise<string | undefined>;
  withVersion<T>(groupRef: string, version: string | undefined, fn: () => Promise<T>): Promise<T | undefined>;
  name(groupRef: string): Promise<string | undefined>;
  withRosterLock<T>(id: string, fn: (project: Project) => Promise<T>): Promise<T | null>;
}

export function projectGroupRef(id: string): string {
  return `${PROJECT_GROUP_PREFIX}${id}`;
}

export function projectScopeId(id: string): ScopeId {
  return scopeId("group", projectGroupRef(id));
}

export function projectIdFromGroupRef(ref: string): string | null {
  if (!isProjectGroupRef(ref)) return null;
  const id = ref.slice(PROJECT_GROUP_PREFIX.length);
  return id && !id.includes(":") ? id : null;
}

export function isProjectGroupRef(ref: string): boolean {
  return ref.startsWith(PROJECT_GROUP_PREFIX);
}

export type ProjectIcon =
  | { kind: "emoji"; value: string; bg?: string }
  | { kind: "custom"; name: string; bg?: string }
  | { kind: "image"; url: string; bg?: string };

const ONE_EMOJI = /^\p{RGI_Emoji}$/v;
const ICON_BGS = new Set(["coral", "amber", "gold", "sage", "teal", "sky", "indigo", "violet", "rose", "slate"]);

function validIconBg(icon: Record<string, unknown>): boolean {
  if (!("bg" in icon) || icon.bg === undefined) return true;
  return typeof icon.bg === "string" && ICON_BGS.has(icon.bg);
}

function validIconKeys(icon: Record<string, unknown>, key: string): boolean {
  return Object.keys(icon).every((k) => k === "kind" || k === key || k === "bg") && validIconBg(icon);
}

export const PROJECT_ICON_HINT =
  'icon must be {kind:"emoji",value:<one emoji>}, {kind:"custom",name:<workspace custom emoji>}, {kind:"image",url:<https image URL>}, or null';

export function validProjectIcon(value: unknown): value is ProjectIcon | null {
  if (value === null) return true;
  if (typeof value !== "object" || !value) return false;
  const icon = value as Record<string, unknown>;
  if (icon.kind === "emoji")
    return validIconKeys(icon, "value") && typeof icon.value === "string" && ONE_EMOJI.test(icon.value);
  if (icon.kind === "custom")
    return validIconKeys(icon, "name") && typeof icon.name === "string" && icon.name.length > 0;
  if (icon.kind === "image") return validIconKeys(icon, "url") && typeof icon.url === "string" && imageUrl(icon.url);
  return false;
}

function imageUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function sameIcon(a: ProjectIcon | null | undefined, b: ProjectIcon | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return JSON.stringify(a) === JSON.stringify(b);
}

function cleanName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, 200);
}

function visible(project: Project): Project {
  return {
    ...project,
    memberIds: [...project.memberIds],
    ...(project.channelMemberIds ? { channelMemberIds: [...project.channelMemberIds] } : {}),
    ...(project.slackChannel ? { slackChannel: { ...project.slackChannel } } : {}),
  };
}

function effectiveMemberIds(project: Pick<Project, "memberIds" | "channelMemberIds">): string[] {
  const byKey = new Map<string, string>();
  for (const id of [...project.memberIds, ...(project.channelMemberIds ?? [])]) {
    const key = personKey(id);
    if (!byKey.has(key)) byKey.set(key, id);
  }
  return [...byKey.values()];
}

export function activeMemberIds(
  project: Pick<Project, "ownerId" | "memberIds" | "channelMemberIds">,
  isActiveMember: (principalId: string) => boolean = () => true,
): string[] {
  return isActiveMember(project.ownerId) ? effectiveMemberIds(project).filter(isActiveMember) : [];
}

export function createProjectStore(
  backing: DurableMap<Project>,
  opts: {
    now?: () => number;
    id?: () => string;
    isActiveMember?: (principalId: string) => boolean;
    advisoryLock: AdvisoryLock;
  },
): ProjectStore {
  const now = opts.now ?? Date.now;
  const nextId = opts.id ?? randomUUID;
  const isActiveMember = opts.isActiveMember ?? (() => true);
  const advisoryLock = opts.advisoryLock;
  const queue = createKeyedQueue<string>();
  const withLock = <T>(id: string, fn: () => Promise<T>): Promise<T> =>
    queue(id, () => advisoryLock.withLock(`project:${id}`, fn));

  async function projectForGroup(groupRef: string): Promise<Project | undefined> {
    const id = projectIdFromGroupRef(groupRef);
    if (!id) return undefined;
    const project = await backing.get(id);
    return project?.orgId === configOrgId() ? project : undefined;
  }

  function rosterOf(project: Project): { members: string[]; version: string } {
    return { members: activeMemberIds(project, isActiveMember), version: String(project.updatedAt) };
  }

  async function mutate(
    id: string,
    actorId: string,
    memberId: string,
    add: boolean,
    effect?: ProjectMutationEffect,
  ): Promise<ProjectMutation> {
    return withLock(id, async () => {
      if (!memberId) return { status: "invalid_member" };
      const outcome: { status: ProjectMutation["status"] } = { status: "not_found" };
      let changed = false;
      const updated = await backing.update(id, (project) => {
        const canChangeRoster = add
          ? project.memberIds.some((member) => samePerson(member, actorId))
          : samePerson(project.ownerId, actorId);
        if (!canChangeRoster || !isActiveMember(project.ownerId) || !isActiveMember(actorId)) {
          outcome.status = "forbidden";
          return project;
        }
        if (samePerson(memberId, project.ownerId)) {
          outcome.status = "invalid_member";
          return project;
        }
        outcome.status = "ok";
        let memberIds = project.memberIds;
        if (add) {
          if (!project.memberIds.some((member) => samePerson(member, memberId)))
            memberIds = [...project.memberIds, memberId];
        } else {
          memberIds = project.memberIds.filter((member) => !samePerson(member, memberId));
        }
        if (
          memberIds.length === project.memberIds.length &&
          memberIds.every((member, i) => member === project.memberIds[i])
        )
          return project;
        changed = true;
        return { ...project, memberIds, updatedAt: Math.max(now(), project.updatedAt + 1) };
      });
      if (!updated) return { status: "not_found" };
      if (outcome.status !== "ok") return { status: outcome.status };
      const result = { status: "ok" as const, project: visible(updated), changed };
      await effect?.(result);
      return result;
    });
  }

  return {
    async create(input) {
      const name = cleanName(input.name);
      if (!name || !input.ownerId) throw new Error("project requires name and ownerId");
      const at = now();
      const project: Project = {
        id: nextId(),
        orgId: configOrgId(),
        name,
        ownerId: input.ownerId,
        memberIds: [input.ownerId],
        createdAt: at,
        updatedAt: at,
      };
      const stored = await backing.putIfAbsent(project.id, project);
      if (stored.createdAt !== project.createdAt || stored.ownerId !== project.ownerId)
        throw new Error("project id collision");
      return visible(stored);
    },
    async get(id) {
      const project = await backing.get(id);
      return project ? visible(project) : null;
    },
    async listForMember(principalId, ids) {
      if (ids?.length === 0) return [];
      const projects = ids ? await backing.select({ where: { field: "id", anyOfFold: ids } }) : await backing.all();
      const requested = ids && new Set(ids);
      return projects
        .filter(
          (project) =>
            (!requested || requested.has(project.id)) &&
            project.orgId === configOrgId() &&
            isActiveMember(project.ownerId) &&
            isActiveMember(principalId) &&
            effectiveMemberIds(project).some((member) => samePerson(member, principalId)),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(visible);
    },
    addMember: (id, ownerId, memberId, effect) => mutate(id, ownerId, memberId, true, effect),
    removeMember: (id, ownerId, memberId, effect) => mutate(id, ownerId, memberId, false, effect),
    async rename(id, ownerId, name, effect) {
      return withLock(id, async () => {
        const clean = cleanName(name);
        if (!clean) return { status: "invalid_name" };
        const outcome: { status: ProjectMutation["status"] } = { status: "not_found" };
        let changed = false;
        const updated = await backing.update(id, (project) => {
          if (!samePerson(project.ownerId, ownerId) || !isActiveMember(ownerId)) {
            outcome.status = "forbidden";
            return project;
          }
          outcome.status = "ok";
          if (project.name === clean) return project;
          changed = true;
          return { ...project, name: clean };
        });
        if (!updated) return { status: "not_found" };
        if (outcome.status !== "ok") return { status: outcome.status };
        const result = { status: "ok" as const, project: visible(updated), changed };
        await effect?.(result);
        return result;
      });
    },
    async setIcon(id, actorId, icon, effect) {
      if (!validProjectIcon(icon)) return { status: "invalid_icon" };
      return withLock(id, async () => {
        const outcome: { status: ProjectMutation["status"] } = { status: "not_found" };
        let changed = false;
        const updated = await backing.update(id, (project) => {
          const isMember = effectiveMemberIds(project).some((member) => samePerson(member, actorId));
          if (!isMember || !isActiveMember(project.ownerId) || !isActiveMember(actorId)) {
            outcome.status = "forbidden";
            return project;
          }
          outcome.status = "ok";
          if (sameIcon(project.icon ?? null, icon)) return project;
          changed = true;
          if (icon === null) {
            const { icon: _dropped, ...rest } = project;
            return rest;
          }
          return { ...project, icon };
        });
        if (!updated) return { status: "not_found" };
        if (outcome.status !== "ok") return { status: outcome.status };
        const result = { status: "ok" as const, project: visible(updated), changed };
        await effect?.(result);
        return result;
      });
    },
    async setSlackChannel(id, actorId, link, effect) {
      return withLock(id, async () => {
        const outcome: { status: ProjectMutation["status"] } = { status: "not_found" };
        let changed = false;
        let previous: Project | undefined;
        const updated = await backing.update(id, (project) => {
          const isMember = project.memberIds.some((member) => samePerson(member, actorId));
          if (!isMember || !isActiveMember(project.ownerId) || !isActiveMember(actorId)) {
            outcome.status = "forbidden";
            return project;
          }
          outcome.status = "ok";
          previous = visible(project);
          const current = project.slackChannel;
          if (!link) {
            if (!current) return project;
            changed = true;
            const { slackChannel: _dropped, channelMemberIds: _members, ...rest } = project;
            const removedDerived = (_members ?? []).some(
              (m) => !project.memberIds.some((member) => samePerson(member, m)),
            );
            return removedDerived ? { ...rest, updatedAt: Math.max(now(), project.updatedAt + 1) } : rest;
          }
          if (current && current.channelId === link.channelId && current.channelName === link.channelName)
            return project;
          changed = true;
          const nextSlack = {
            channelId: link.channelId,
            channelName: link.channelName,
            linkedBy: actorId,
            linkedAt: now(),
          };
          if (current && current.channelId !== link.channelId) {
            const { channelMemberIds: _members, ...rest } = project;
            const removedDerived = (_members ?? []).some(
              (m) => !project.memberIds.some((member) => samePerson(member, m)),
            );
            return {
              ...rest,
              ...(removedDerived ? { updatedAt: Math.max(now(), project.updatedAt + 1) } : {}),
              slackChannel: nextSlack,
            };
          }
          return { ...project, slackChannel: nextSlack };
        });
        if (!updated) return { status: "not_found" };
        if (outcome.status !== "ok") return { status: outcome.status };
        const result = { status: "ok" as const, project: visible(updated), changed };
        await effect?.(result, previous);
        return result;
      });
    },
    async syncChannelMembers(id, memberIds, channelName, effect, expectedChannelId) {
      return withLock(id, async () => {
        const outcome: { status: ProjectMutation["status"] } = { status: "not_found" };
        let changed = false;
        let previous: Project | undefined;
        const next = [...new Set(memberIds)].sort();
        const updated = await backing.update(id, (project) => {
          if (!project.slackChannel || !isActiveMember(project.ownerId)) {
            outcome.status = "forbidden";
            return project;
          }
          outcome.status = "ok";
          if (expectedChannelId && project.slackChannel.channelId !== expectedChannelId) return project;
          previous = visible(project);
          const current = [...(project.channelMemberIds ?? [])].sort();
          const sameMembers = current.length === next.length && current.every((m, i) => m === next[i]);
          const currentKeys = new Set(current.map(personKey));
          const nextKeys = new Set(next.map(personKey));
          const samePeople = currentKeys.size === nextKeys.size && [...currentKeys].every((k) => nextKeys.has(k));
          const nextName = channelName ?? project.slackChannel.channelName;
          const sameName = nextName === project.slackChannel.channelName;
          if (sameMembers && sameName) return project;
          changed = true;
          return {
            ...project,
            channelMemberIds: next,
            slackChannel: { ...project.slackChannel, channelName: nextName },
            ...(samePeople ? {} : { updatedAt: Math.max(now(), project.updatedAt + 1) }),
          };
        });
        if (!updated) return { status: "not_found" };
        if (outcome.status !== "ok") return { status: outcome.status };
        const result = { status: "ok" as const, project: visible(updated), changed };
        await effect?.(result, previous);
        return result;
      });
    },
    async listLinked() {
      return (await backing.all())
        .filter((project) => project.orgId === configOrgId() && project.slackChannel && isActiveMember(project.ownerId))
        .map(visible);
    },
    async slackChannel(groupRef) {
      const project = await projectForGroup(groupRef);
      if (!project || !isActiveMember(project.ownerId) || !project.slackChannel) return undefined;
      return { ...project.slackChannel };
    },
    recognizes: isProjectGroupRef,
    async membership(groupRef, principalId) {
      const project = await projectForGroup(groupRef);
      return project
        ? isActiveMember(project.ownerId) &&
            isActiveMember(principalId) &&
            effectiveMemberIds(project).some((member) => samePerson(member, principalId))
        : undefined;
    },
    async rostersMany(groupRefs) {
      const ids = groupRefs.flatMap((ref) => projectIdFromGroupRef(ref) ?? []);
      if (!ids.length) return new Map();
      const wanted = new Set(ids);
      const projects = await backing.select({ where: { field: "id", anyOfFold: ids } });
      return new Map(
        projects
          .filter((p) => wanted.has(p.id) && p.orgId === configOrgId())
          .map((p) => [projectGroupRef(p.id), rosterOf(p)]),
      );
    },
    async members(groupRef) {
      const project = await projectForGroup(groupRef);
      if (!project) return undefined;
      return activeMemberIds(project, isActiveMember);
    },
    async roster(groupRef) {
      const project = await projectForGroup(groupRef);
      return project && rosterOf(project);
    },
    async version(groupRef) {
      const project = await projectForGroup(groupRef);
      return project ? String(project.updatedAt) : undefined;
    },
    async withVersion(groupRef, version, fn) {
      const id = projectIdFromGroupRef(groupRef);
      if (!id) return undefined;
      return withLock(id, async () => {
        const project = await backing.get(id);
        if (!project || project.orgId !== configOrgId() || String(project.updatedAt) !== version) return undefined;
        return fn();
      });
    },
    async name(groupRef) {
      const project = await projectForGroup(groupRef);
      return project && isActiveMember(project.ownerId) ? project.name : undefined;
    },
    async withRosterLock(id, fn) {
      return withLock(id, async () => {
        const project = await backing.get(id);
        return project ? fn(visible(project)) : null;
      });
    },
  };
}
