import { hostMatches } from "../resolution/egress-policy.ts";

export type GitHost = "github.com" | "gitlab.com";

export interface GitRemote {
  host: GitHost;
  username: string;
  services: readonly string[];
  loginFiles: readonly string[];
  configEnv: string;
  tokenPath: readonly string[];
  api: { host: string; allowedPathPrefixes?: string[] };
}

export const GITHUB: GitRemote = {
  host: "github.com",
  username: "x-access-token",
  services: ["github", "gh"],
  loginFiles: [".config/gh/hosts.yml"],
  configEnv: "GH_CONFIG_DIR",
  tokenPath: ["github.com", "oauth_token"],
  api: { host: "api.github.com" },
};

export const GITLAB_HOST_PATH = ["hosts", "gitlab.com"];
export const GITLAB: GitRemote = {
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

export const GIT_REMOTES = [GITHUB, GITLAB];

export const gitRemoteAt = (hostname: string): GitRemote | undefined =>
  GIT_REMOTES.find((remote) => hostMatches(hostname, remote.host));

export const repositoryName = (host: string, path: readonly string[]): string =>
  gitRemoteAt(host) === GITLAB ? [GITLAB.host, ...path].join("/") : path.slice(-2).join("/");
