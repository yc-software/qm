import { GITHUB_TOKEN_PREFIXES, GITLAB_TOKEN_PREFIXES } from "../../plugins/chassis/src/redact-secrets.ts";
import type { BrokerFetch } from "../api/credential-broker.ts";
import { gitLabLoginExpiry, isLoginFile, readLogin, refreshedGitLabLogin } from "./git-login.ts";
import { GIT_REMOTES, GITLAB, gitRemoteAt, type GitRemote } from "./git-remotes.ts";
import { samePerson } from "../directory/person.ts";
import { personalScope, type ScopeId } from "../types.ts";
import { publicFetch } from "../util/network.ts";
import {
  credentialHandle,
  isValidCredentialSlug,
  type Keychain,
  type KeychainCredential,
  type MaterializedCred,
  type ServiceCredentialReader,
  type ServiceCredentialStore,
} from "./keychain.ts";

export const gitConfigEnv = (path: string): string | undefined =>
  GIT_REMOTES.find((remote) => remote.loginFiles.includes(path))?.configEnv;

const isService = (remote: GitRemote, service: string | undefined): boolean =>
  remote.services.includes(service?.trim().toLowerCase() ?? "");

const credentialPaths = (credential: { target?: string; targets?: readonly string[] }): string[] =>
  [credential.target, ...(credential.targets ?? [])].filter((path) => path !== undefined);

export function personalGitRemote(
  credential: Pick<KeychainCredential, "service" | "kind" | "managed" | "fields" | "envKey" | "target" | "targets">,
): GitRemote | undefined {
  if (credential.managed || credential.fields?.length) return undefined;
  if (credential.kind === "env")
    return credential.envKey ? GIT_REMOTES.find((remote) => isService(remote, credential.service)) : undefined;
  if (credential.kind !== "file") return undefined;
  const paths = credentialPaths(credential);
  return GIT_REMOTES.find((remote) => paths.some((path) => isLoginFile(remote, path)));
}

async function personalGitSecret(
  keychain: Keychain,
  remote: GitRemote,
  materialized: MaterializedCred,
  envKey: string | undefined,
  fetchImpl: BrokerFetch,
): Promise<string | undefined> {
  if (materialized.kind === "env") return materialized.env.find((entry) => entry.key === envKey)?.value;
  const files =
    remote === GITLAB
      ? await keychain.refreshFiles(materialized, gitLabLoginExpiry, (current, now) =>
          refreshedGitLabLogin(current, now, fetchImpl),
        )
      : materialized.files;
  return readLogin(remote, files)?.field(remote.tokenPath);
}

function personalGitBasicCredential(remote: GitRemote, secret: string): string {
  return Buffer.from(`${remote.username}:${secret}`).toString("base64");
}

export function personalCredentialId(handle: string): string | undefined {
  const separator = handle.lastIndexOf(":");
  return separator > 0 ? handle.slice(separator + 1) : undefined;
}

async function ownGitCredential(keychain: Keychain, actorId: string, handle: string) {
  const id = personalCredentialId(handle);
  const credential = id ? await keychain.getCredential(id) : null;
  if (!credential || !samePerson(credential.ownerId, actorId) || credentialHandle(credential) !== handle) return;
  const remote = personalGitRemote(credential);
  return remote && { credential, remote };
}

export async function gitCredentialHost(
  handle: string,
  actorId: string,
  {
    serviceCreds,
    keychain,
  }: { serviceCreds: Pick<ServiceCredentialStore, "serviceCredentialHost">; keychain: Keychain },
  orgScopeId: ScopeId,
): Promise<string | undefined> {
  if (personalCredentialId(handle)) return (await ownGitCredential(keychain, actorId, handle))?.remote.host;
  return serviceCreds.serviceCredentialHost(orgScopeId, handle);
}

function personalGitReader(
  keychain: Keychain,
  actorId: string,
  use: "git" | "api",
  fetchImpl: BrokerFetch,
): ServiceCredentialReader {
  return {
    async getServiceCredentialSecret(_orgScopeId, handle) {
      const own = await ownGitCredential(keychain, actorId, handle);
      if (!own) return null;
      const { credential, remote } = own;
      const materialized = await keychain.materializeOwnById(actorId, credential.id, personalScope(actorId));
      const secret = await personalGitSecret(keychain, remote, materialized, credential.envKey, fetchImpl);
      if (!secret) return null;
      const common = {
        slug: handle,
        name: credential.service,
        delivery: "broker" as const,
        deployments: false,
        enabled: true,
      };
      return use === "git"
        ? {
            ...common,
            secret: personalGitBasicCredential(remote, secret),
            host: remote.host,
            injection: { scheme: "Basic " },
            allowedMethods: ["GET", "POST"],
          }
        : {
            ...common,
            secret,
            ...remote.api,
            injection: { scheme: "Bearer " },
            allowedMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
          };
    },
  };
}

export function brokerCredentialReader(
  slug: string,
  stores: { serviceCreds: ServiceCredentialReader; keychain?: Keychain; brokerFetch?: BrokerFetch },
  actorId: string,
  use: "git" | "api",
): ServiceCredentialReader | undefined {
  if (isValidCredentialSlug(slug)) return stores.serviceCreds;
  return stores.keychain && personalGitReader(stores.keychain, actorId, use, stores.brokerFetch ?? publicFetch);
}

const loginDirectory = (file: string): string => file.slice(0, file.lastIndexOf("/") + 1);

function statedHost(host: string): string | undefined {
  const name = URL.parse(host.includes("://") ? host.trim() : `https://${host.trim()}`)?.hostname;
  return name?.includes(".") ? name : undefined;
}

export type CredentialUse = "git" | "other" | "unstated";

export function credentialUse(credential: {
  service?: string;
  host?: string;
  target?: string;
  targets?: readonly string[];
}): CredentialUse {
  const paths = credentialPaths(credential);
  const host = statedHost(credential.host ?? "");
  const git =
    (host && gitRemoteAt(host)) ||
    GIT_REMOTES.some(
      (remote) =>
        isService(remote, credential.service) ||
        remote.loginFiles.some((file) => paths.some((path) => path.includes(loginDirectory(file)))),
    );
  if (git) return "git";
  return host ? "other" : "unstated";
}

export const carriesGitToken = (text: string): boolean =>
  [...GITHUB_TOKEN_PREFIXES, ...GITLAB_TOKEN_PREFIXES].some((prefix) => text.includes(prefix));

const UNMARKED_GITLAB_LOGIN = /(?<![\w-])(?:[0-9a-f]{64}|[\w-]{27,}\.01\.[0-9a-z]{9})(?![\w-])/;

export const couldBeGitLabLogin = (text: string): boolean => UNMARKED_GITLAB_LOGIN.test(text);
