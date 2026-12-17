interface ParsedURL {
  origin: string;
  pathname: string;
  search: string;
  username: string;
  password: string;
  params: Record<string, string>;
}

declare const parseURL: (raw: string) => ParsedURL | null | undefined;

export function installHostURL(): void {
  if (typeof globalThis.URL === "function" || typeof parseURL !== "function") return;
  globalThis.URL = class {
    origin: string;
    pathname: string;
    search: string;
    username: string;
    password: string;
    searchParams: { get: (name: string) => string | null };
    constructor(raw: string) {
      const parsed = parseURL(raw);
      if (!parsed) throw new TypeError(`Invalid URL: ${raw}`);
      ({ origin: this.origin, pathname: this.pathname, search: this.search } = parsed);
      ({ username: this.username, password: this.password } = parsed);
      this.searchParams = { get: (name) => parsed.params[name] ?? null };
    }
  } as unknown as typeof URL;
}
