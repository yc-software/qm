export function instanceUrl(value) {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("Use an HTTPS URL, or HTTP for a local dev instance.");
  }
  if (url.username || url.password) throw new Error("Use a URL without embedded credentials.");
  return url.href;
}

export function externalUrl(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:", "tel:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

const sameOrigin = (url, origin, protocols = ["https:", "http:"]) =>
  url.origin === origin && !url.username && !url.password && protocols.includes(url.protocol);

const resumable = (url, origin) => sameOrigin(url, origin) && !url.pathname.startsWith("/auth/");

export function browserLoginUrl(value, origin) {
  const url = new URL(value);
  return (
    url.origin === origin &&
    ["/auth/login", "/auth/trusted/login"].some(
      (route) => url.pathname === route || url.pathname.startsWith(`${route}/`),
    )
  );
}

export function loginDestination(value, instance, current = instance) {
  const base = new URL(instance);
  const page = new URL(current || instance);
  let fallback = base.pathname.startsWith("/auth/") ? new URL("/", base).href : base.href;
  if (resumable(page, base.origin)) fallback = page.href;
  try {
    const login = new URL(value);
    const returnTo = browserLoginUrl(login.href, base.origin) && login.searchParams.get("returnTo");
    if (!returnTo) return fallback;
    const destination = new URL(returnTo, base.origin);
    return resumable(destination, base.origin) ? destination.href : fallback;
  } catch {
    return fallback;
  }
}

export function internalUrl(value, origin) {
  if (value === "about:blank") return true;
  try {
    return sameOrigin(new URL(value), origin, ["https:", "http:", "blob:"]);
  } catch {
    return false;
  }
}
