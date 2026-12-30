import { isScalar, parseDocument } from "yaml";
import type { BrokerFetch } from "../api/credential-broker.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import { errMessage } from "../util/errors.ts";
import { GITLAB, GITLAB_HOST_PATH, type GitRemote } from "./git-remotes.ts";
import { type CredentialFile, GitLabLoginError, KeychainError } from "./keychain.ts";

export const isLoginFile = (remote: GitRemote, path: string): boolean =>
  remote.loginFiles.some((file) => path.endsWith(file));

export function readLogin(remote: GitRemote, files: CredentialFile[]) {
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

const GITLAB_REFRESH_TOKEN = [...GITLAB_HOST_PATH, "oauth2_refresh_token"];

export function gitLabLoginExpiry(files: CredentialFile[]): number | undefined {
  const login = readLogin(GITLAB, files);
  return login?.field(GITLAB_REFRESH_TOKEN)
    ? Date.parse(login.field([...GITLAB_HOST_PATH, "oauth2_expiry_date"]) ?? "")
    : undefined;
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

export async function refreshedGitLabLogin(files: CredentialFile[], now: number, fetchImpl: BrokerFetch) {
  const login = readLogin(GITLAB, files)!;
  const refreshToken = login.field(GITLAB_REFRESH_TOKEN)!;
  const mask = createExactSecretValueMasker([refreshToken]);
  const { status, text } = await fetchImpl(`https://${GITLAB.host}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: GLAB_CLIENT_ID,
      redirect_uri: GLAB_REDIRECT_URI,
    }),
  })
    .then(async (response) => ({ status: response.status, text: await response.text() }))
    .catch((error: unknown) => {
      throw new GitLabLoginError(
        503,
        `GitLab could not be reached to renew the glab login: ${mask(errMessage(error))}`,
      );
    });
  const fresh = renewal(text);
  const answer = `HTTP ${status}${fresh?.error ? `, ${mask(fresh.error)}` : ""}`;
  if (status !== 200 && status !== 400 && status !== 401)
    throw new GitLabLoginError(503, `GitLab could not renew the glab login (${answer}). Try again shortly.`);
  if (status !== 200 || !fresh?.access_token || !fresh.refresh_token || !Number.isFinite(fresh.expires_in)) {
    const why =
      status === 200 ? "GitLab's renewal of the glab login was unusable" : "GitLab refused to renew the glab login";
    throw new GitLabLoginError(410, `${why} (${answer}). Sign in again with glab auth login.`);
  }
  const expiry = new Date(now + fresh.expires_in! * 1000).toISOString();
  for (const [key, value] of [
    ["token", fresh.access_token],
    ["oauth2_refresh_token", fresh.refresh_token],
    ["oauth2_expiry_date", expiry],
  ])
    login.doc.setIn([...GITLAB_HOST_PATH, key], login.doc.createNode(value));
  const contentBase64 = Buffer.from(String(login.doc)).toString("base64");
  return files.map((file) => (file === login.file ? { ...file, contentBase64 } : file));
}
