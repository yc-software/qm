import { parseDocument } from "yaml";
import { samePerson } from "../directory/person.ts";
import { personalScope } from "../types.ts";
import {
  credentialHandle,
  isValidCredentialSlug,
  type Keychain,
  KeychainError,
  type KeychainCredential,
  type MaterializedCred,
  type ServiceCredentialReader,
} from "./keychain.ts";

interface PersonalGitRemote {
  host: string;
  username: string;
}

const GITHUB: PersonalGitRemote = { host: "github.com", username: "x-access-token" };

const GH_CONFIG_DIR = ".config/gh/";
const GH_LOGIN_FILE = `${GH_CONFIG_DIR}hosts.yml`;

const isGitHubService = (service: string | undefined): boolean =>
  ["github", "gh"].includes(service?.trim().toLowerCase() ?? "");

const credentialPaths = (credential: { target?: string; targets?: readonly string[] }): string[] =>
  [credential.target, ...(credential.targets ?? [])].filter((path) => path !== undefined);

export function personalGitRemote(
  credential: Pick<KeychainCredential, "service" | "kind" | "managed" | "fields" | "envKey" | "target" | "targets">,
): PersonalGitRemote | undefined {
  if (credential.managed || credential.fields?.length) return undefined;
  if (credential.kind === "env") return isGitHubService(credential.service) && credential.envKey ? GITHUB : undefined;
  const login = credential.kind === "file" && credentialPaths(credential).some((path) => path.endsWith(GH_LOGIN_FILE));
  return login ? GITHUB : undefined;
}

function personalGitSecret(materialized: MaterializedCred, envKey: string | undefined): string | undefined {
  if (materialized.kind === "env") return materialized.env.find((entry) => entry.key === envKey)?.value;
  const login = materialized.files.find((file) => file.path.endsWith(GH_LOGIN_FILE));
  if (!login) return undefined;
  const doc = parseDocument(Buffer.from(login.contentBase64, "base64").toString("utf8"), { prettyErrors: false });
  if (doc.errors.length)
    throw new KeychainError(422, `gh login hosts.yml is not valid YAML (${doc.errors.map((e) => e.code).join(", ")})`);
  const hosts: unknown = doc.toJS();
  const token = (hosts as Record<string, { oauth_token?: unknown } | undefined> | null)?.[GITHUB.host]?.oauth_token;
  return typeof token === "string" && token ? token : undefined;
}

function personalGitBasicCredential(remote: PersonalGitRemote, secret: string): string {
  return Buffer.from(`${remote.username}:${secret}`).toString("base64");
}

export function personalCredentialId(handle: string): string | undefined {
  const separator = handle.lastIndexOf(":");
  return separator > 0 ? handle.slice(separator + 1) : undefined;
}

function personalGitHubReader(keychain: Keychain, actorId: string, use: "git" | "api"): ServiceCredentialReader {
  return {
    async getServiceCredentialSecret(_orgScopeId, handle) {
      const id = personalCredentialId(handle);
      const credential = id ? await keychain.getCredential(id) : null;
      const remote =
        credential && samePerson(credential.ownerId, actorId) && credentialHandle(credential) === handle
          ? personalGitRemote(credential)
          : undefined;
      if (!credential || !remote) return null;
      const materialized = await keychain.materializeOwnById(actorId, credential.id, personalScope(actorId));
      const secret = personalGitSecret(materialized, credential.envKey);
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
            host: `api.${remote.host}`,
            injection: { scheme: "Bearer " },
            allowedMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
          };
    },
  };
}

export function brokerCredentialReader(
  slug: string,
  stores: { serviceCreds: ServiceCredentialReader; keychain?: Keychain },
  actorId: string,
  use: "git" | "api",
): ServiceCredentialReader | undefined {
  if (isValidCredentialSlug(slug)) return stores.serviceCreds;
  return stores.keychain && personalGitHubReader(stores.keychain, actorId, use);
}

const isGitHubHost = (host: string): boolean => {
  const name = host.trim().toLowerCase();
  return name === "github.com" || name.endsWith(".github.com");
};

export function isGitHubCredential(credential: {
  service?: string;
  host?: string;
  target?: string;
  targets?: readonly string[];
}): boolean {
  return (
    isGitHubService(credential.service) ||
    (credential.host !== undefined && isGitHubHost(credential.host)) ||
    credentialPaths(credential).some((path) => path.includes(GH_CONFIG_DIR))
  );
}

const GITHUB_TOKEN_PREFIXES = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"];

export const carriesGitHubToken = (text: string): boolean =>
  GITHUB_TOKEN_PREFIXES.some((prefix) => text.includes(prefix));
