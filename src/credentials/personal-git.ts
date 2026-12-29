import { GITHUB_TOKEN_PREFIXES, GITLAB_TOKEN_PREFIXES } from "../../plugins/chassis/src/redact-secrets.ts";
import { isScalar, parseDocument } from "yaml";
import type { BrokerFetch } from "../api/credential-broker.ts";
import { samePerson } from "../directory/person.ts";
import { personalScope, type ScopeId } from "../types.ts";
import { errMessage } from "../util/errors.ts";
import { publicFetch } from "../util/network.ts";
import {
  type CredentialFile,
  credentialHandle,
  isValidCredentialSlug,
  type Keychain,
  KeychainError,
  type KeychainCredential,
  type MaterializedCred,
  type ServiceCredentialReader,
  type ServiceCredentialStore,
} from "./keychain.ts";

interface PersonalGitRemote {
  host: string;
  username: string;
  services: readonly string[];
  loginFiles: readonly string[];
  configEnv: string;
  tokenPath: readonly string[];
  api: { host: string; allowedPathPrefixes?: string[] };
}

const GITHUB: PersonalGitRemote = {
  host: "github.com",
  username: "x-access-token",
  services: ["github", "gh"],
  loginFiles: [".config/gh/hosts.yml"],
  configEnv: "GH_CONFIG_DIR",
  tokenPath: ["github.com", "oauth_token"],
  api: { host: "api.github.com" },
};

const GITLAB_HOST_PATH = ["hosts", "gitlab.com"];
const GITLAB: PersonalGitRemote = {
  host: "gitlab.com",
  username: "oauth2",
  services: ["gitlab", "glab"],
  loginFiles: [
    ".config/glab-cli/config.yml",
    ".config/glab/config.yml",
    "Library/Application Support/glab-cli/config.yml",
  ],
  configEnv: "GLAB_CONFIG_DIR",
  tokenPath: [...GITLAB_HOST_PATH, "token"],
  api: { host: "gitlab.com", allowedPathPrefixes: ["/api/"] },
};

const REMOTES = [GITHUB, GITLAB];

export const gitConfigEnv = (path: string): string | undefined =>
  REMOTES.find((remote) => remote.loginFiles.includes(path))?.configEnv;

const isService = (remote: PersonalGitRemote, service: string | undefined): boolean =>
  remote.services.includes(service?.trim().toLowerCase() ?? "");

const credentialPaths = (credential: { target?: string; targets?: readonly string[] }): string[] =>
  [credential.target, ...(credential.targets ?? [])].filter((path) => path !== undefined);

export function personalGitRemote(
  credential: Pick<KeychainCredential, "service" | "kind" | "managed" | "fields" | "envKey" | "target" | "targets">,
): PersonalGitRemote | undefined {
  if (credential.managed || credential.fields?.length) return undefined;
  if (credential.kind === "env")
    return credential.envKey ? REMOTES.find((remote) => isService(remote, credential.service)) : undefined;
  if (credential.kind !== "file") return undefined;
  const paths = credentialPaths(credential);
  return REMOTES.find((remote) => paths.some((path) => isLoginFile(remote, path)));
}

const isLoginFile = (remote: PersonalGitRemote, path: string): boolean =>
  remote.loginFiles.some((file) => path.endsWith(file));

function readLogin(remote: PersonalGitRemote, files: CredentialFile[]) {
  const file = files.find(({ path }) => isLoginFile(remote, path));
  if (!file) return undefined;
  const doc = parseDocument(Buffer.from(file.contentBase64, "base64").toString("utf8"), { prettyErrors: false });
  if (doc.errors.length)
    throw new KeychainError(
      422,
      `${remote.services[1]} login ${file.path.split("/").at(-1)} is not valid YAML (${doc.errors.map((e) => e.code).join(", ")})`,
    );
  const field = (path: readonly string[]): string | undefined => {
    const node = doc.getIn(path, true);
    if (!isScalar(node)) return undefined;
    const text = remote === GITLAB ? node.source : node.value;
    return typeof text === "string" && text ? text : undefined;
  };
  return { file, doc, field };
}

const GLAB_CLIENT_ID = "41d48f9422ebd655dd9cf2947d6979681dfaddc6d0c56f7628f6ada59559af1e";
const GLAB_REDIRECT_URI = "http://localhost:7171/auth/redirect";
const REFRESH_EARLY_MS = 5 * 60_000;

function expiringGitLabLogin(files: CredentialFile[]) {
  const login = readLogin(GITLAB, files);
  const expiry = Date.parse(login?.field([...GITLAB_HOST_PATH, "oauth2_expiry_date"]) ?? "");
  const refreshToken = login?.field([...GITLAB_HOST_PATH, "oauth2_refresh_token"]);
  return login && refreshToken && expiry - REFRESH_EARLY_MS <= Date.now() ? { ...login, refreshToken } : undefined;
}

interface Renewal {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

function renewal(text: string): Renewal | undefined {
  try {
    return JSON.parse(text) as Renewal;
  } catch {
    return undefined;
  }
}

async function refreshedGitLabLogin(files: CredentialFile[], fetchImpl: BrokerFetch) {
  const login = expiringGitLabLogin(files);
  if (!login) return undefined;
  const { status, text } = await fetchImpl(`https://${GITLAB.host}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: login.refreshToken,
      client_id: GLAB_CLIENT_ID,
      redirect_uri: GLAB_REDIRECT_URI,
    }),
  })
    .then(async (response) => ({ status: response.status, text: await response.text() }))
    .catch((error: unknown) => {
      throw new KeychainError(503, `GitLab could not be reached to renew the glab login: ${errMessage(error)}`);
    });
  const fresh = renewal(text);
  const answer = `HTTP ${status}${fresh?.error ? `, ${fresh.error}` : ""}`;
  if (status !== 200 && status !== 400 && status !== 401)
    throw new KeychainError(503, `GitLab could not renew the glab login (${answer}). Try again shortly.`);
  if (status !== 200 || !fresh?.access_token || !fresh.refresh_token || !Number.isFinite(fresh.expires_in)) {
    const why =
      status === 200 ? "GitLab's renewal of the glab login was unusable" : "GitLab refused to renew the glab login";
    throw new KeychainError(410, `${why} (${answer}). Sign in again with glab auth login.`);
  }
  const expiry = new Date(Date.now() + fresh.expires_in! * 1000).toISOString();
  for (const [key, value] of [
    ["token", fresh.access_token],
    ["oauth2_refresh_token", fresh.refresh_token],
    ["oauth2_expiry_date", expiry],
  ])
    login.doc.setIn([...GITLAB_HOST_PATH, key], login.doc.createNode(value));
  const contentBase64 = Buffer.from(String(login.doc)).toString("base64");
  return files.map((file) => (file === login.file ? { ...file, contentBase64 } : file));
}

async function personalGitSecret(
  keychain: Keychain,
  remote: PersonalGitRemote,
  materialized: MaterializedCred,
  envKey: string | undefined,
  fetchImpl: BrokerFetch,
): Promise<string | undefined> {
  if (materialized.kind === "env") return materialized.env.find((entry) => entry.key === envKey)?.value;
  const files =
    remote === GITLAB && expiringGitLabLogin(materialized.files)
      ? await keychain.refreshFiles(materialized, (current) => refreshedGitLabLogin(current, fetchImpl))
      : materialized.files;
  return readLogin(remote, files)?.field(remote.tokenPath);
}

function personalGitBasicCredential(remote: PersonalGitRemote, secret: string): string {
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
  { serviceCreds, keychain }: { serviceCreds: ServiceCredentialStore; keychain: Keychain },
  orgScopeId: ScopeId,
): Promise<string | undefined> {
  if (personalCredentialId(handle)) return (await ownGitCredential(keychain, actorId, handle))?.remote.host;
  return (await serviceCreds.listServiceCredentials(orgScopeId)).find((rec) => rec.slug === handle)?.host;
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

const isRemoteHost = (remote: PersonalGitRemote, host: string): boolean => {
  const name = host.trim().toLowerCase();
  return name === remote.host || name.endsWith(`.${remote.host}`);
};

const loginDirectory = (file: string): string => file.slice(0, file.lastIndexOf("/") + 1);

export function isGitCredential(credential: {
  service?: string;
  host?: string;
  target?: string;
  targets?: readonly string[];
}): boolean {
  const paths = credentialPaths(credential);
  return REMOTES.some(
    (remote) =>
      isService(remote, credential.service) ||
      (credential.host !== undefined && isRemoteHost(remote, credential.host)) ||
      remote.loginFiles.some((file) => paths.some((path) => path.includes(loginDirectory(file)))),
  );
}

export const carriesGitToken = (text: string): boolean =>
  [...GITHUB_TOKEN_PREFIXES, ...GITLAB_TOKEN_PREFIXES].some((prefix) => text.includes(prefix));
