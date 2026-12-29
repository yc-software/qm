import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { instanceUrl } from "./url.mjs";

export async function takeInstallHandoff(directory) {
  const file = path.join(directory, "install.json");
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  await rm(file, { force: true });
  try {
    const { url, token, company } = JSON.parse(raw);
    return {
      url: instanceUrl(url),
      ...(typeof token === "string" && /^[\w.~-]{1,8192}$/.test(token) ? { token } : {}),
      ...(typeof company === "string" && company ? { company } : {}),
    };
  } catch (error) {
    console.error(
      "QM install handoff was ignored:",
      error instanceof SyntaxError ? "unreadable file" : "invalid address",
    );
    return undefined;
  }
}

export function workspaceOrigin(url) {
  return instanceUrl(new URL(url).origin);
}

export function rememberWorkspace(workspaces, url) {
  const origin = workspaceOrigin(url);
  return workspaces.includes(origin) ? workspaces : [...workspaces, origin];
}

export async function readInstance(file) {
  const saved = JSON.parse(await readFile(file, "utf8"));
  const url = instanceUrl(saved.url);
  const workspaces = (Array.isArray(saved.workspaces) ? saved.workspaces : []).reduce((list, entry) => {
    try {
      return rememberWorkspace(list, entry);
    } catch {
      return list;
    }
  }, []);
  return {
    url,
    workspaces: rememberWorkspace(workspaces, url),
    ...(typeof saved.pendingCompany === "string" && saved.pendingCompany
      ? { pendingCompany: saved.pendingCompany }
      : {}),
  };
}

export async function saveInstance(file, url, pendingCompany, workspaces = []) {
  await writeFile(
    `${file}.tmp`,
    JSON.stringify({
      url,
      workspaces: rememberWorkspace(workspaces, url),
      ...(pendingCompany ? { pendingCompany } : {}),
    }),
    { mode: 0o600 },
  );
  await rename(`${file}.tmp`, file);
}

export function redeem(session, instance, fields, cancel) {
  const origin = new URL(instance).origin;
  return session.fetch(new URL("/auth/desktop/redeem", origin).href, {
    method: "POST",
    redirect: "error",
    credentials: "include",
    headers: { "content-type": "application/x-www-form-urlencoded", origin },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.any([...(cancel ? [cancel] : []), AbortSignal.timeout(15_000)]),
  });
}

export async function redeemInstall(session, { url, token }) {
  try {
    const response = await redeem(session, url, { install: token });
    if (!response.ok) {
      console.error("QM install sign-in was refused", response.status);
      return false;
    }
    await session.cookies.flushStore();
    return true;
  } catch (error) {
    console.error("QM install sign-in failed", error);
    return false;
  }
}
