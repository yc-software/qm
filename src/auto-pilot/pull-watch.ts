import { marked } from "marked";
import type { MergeTarget } from "./merge-gate.ts";

export const CI_WINDOW = 30 * 60_000;

export function pullWatchKey({ owner, repo, number }: Pick<MergeTarget, "owner" | "repo" | "number">) {
  return `github.com/${owner}/${repo}#${number}`.toLowerCase();
}

export function citedPullKeys(text: string) {
  const keys = new Set<string>();
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin !== "https://github.com") return;
    const [, owner, repo, kind, value, extra] = url.pathname.toLowerCase().split("/");
    const number = Number(value);
    if (
      owner &&
      repo &&
      kind === "pull" &&
      extra === undefined &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      String(number) === value
    )
      keys.add(pullWatchKey({ owner, repo, number }));
  });
  return keys;
}
