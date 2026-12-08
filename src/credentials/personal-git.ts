import { samePerson } from "../directory/person.ts";
import { personalScope } from "../types.ts";
import {
  credentialHandle,
  isValidCredentialSlug,
  type Keychain,
  type KeychainCredential,
  type ServiceCredentialReader,
} from "./keychain.ts";

interface PersonalGitRemote {
  host: string;
  username: string;
}

const GITHUB: PersonalGitRemote = { host: "github.com", username: "x-access-token" };

export function personalGitRemote(
  credential: Pick<KeychainCredential, "service" | "kind" | "managed" | "fields" | "envKey">,
): PersonalGitRemote | undefined {
  if (credential.kind !== "env" || credential.managed || credential.fields?.length || !credential.envKey)
    return undefined;
  return credential.service === "github" ? GITHUB : undefined;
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
      const secret =
        materialized.kind === "env"
          ? materialized.env.find((entry) => entry.key === credential.envKey)?.value
          : undefined;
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
  const service = credential.service?.trim().toLowerCase();
  return (
    service === "github" ||
    service === "gh" ||
    (credential.host !== undefined && isGitHubHost(credential.host)) ||
    [credential.target, ...(credential.targets ?? [])].some((path) => path?.includes(".config/gh/"))
  );
}

const GITHUB_TOKEN_PREFIXES = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"];

export const carriesGitHubToken = (text: string): boolean =>
  GITHUB_TOKEN_PREFIXES.some((prefix) => text.includes(prefix));
