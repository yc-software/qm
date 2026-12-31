import { nameRequest } from "./error-reporting.ts";

export type RouteShape = { method: string; path: string } | { match: (method: string, pathname: string) => boolean };

interface Matcher {
  test: (pathname: string, params: Record<string, string>) => boolean;
}

export function compilePath(path: string): Matcher {
  const want = path.split("/").map((seg) => (seg.startsWith(":") ? { param: seg.slice(1) } : { literal: seg }));
  return {
    test(pathname, out) {
      const got = pathname.split("/");
      if (got.length !== want.length) return false;
      for (let i = 0; i < want.length; i++) {
        const seg = want[i]!;
        const value = got[i]!;
        if ("literal" in seg) {
          if (value !== seg.literal) return false;
        } else {
          try {
            out[seg.param] = decodeURIComponent(value);
          } catch {
            return false;
          }
        }
      }
      return true;
    },
  };
}

const compiled = new WeakMap<object, Matcher>();

export function findRoute<R extends RouteShape>(
  routes: ReadonlyArray<R>,
  method: string,
  pathname: string,
): { route: R; params: Record<string, string> } | null {
  for (const route of routes) {
    const params: Record<string, string> = {};
    if (!("path" in route)) {
      if (route.match(method, pathname)) return { route, params };
      continue;
    }
    if (route.method !== method) continue;
    const matcher = compiled.get(route) ?? compilePath(route.path);
    compiled.set(route, matcher);
    if (!matcher.test(pathname, params)) continue;
    nameRequest(method, route.path);
    return { route, params };
  }
  return null;
}
