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

export async function readInstance(file) {
  const saved = JSON.parse(await readFile(file, "utf8"));
  return {
    url: instanceUrl(saved.url),
    ...(typeof saved.pendingCompany === "string" && saved.pendingCompany
      ? { pendingCompany: saved.pendingCompany }
      : {}),
  };
}

export async function saveInstance(file, url, pendingCompany) {
  await writeFile(`${file}.tmp`, JSON.stringify({ url, ...(pendingCompany ? { pendingCompany } : {}) }), {
    mode: 0o600,
  });
  await rename(`${file}.tmp`, file);
}

export async function redeemInstall(session, { url, token }) {
  const origin = new URL(url).origin;
  try {
    const response = await session.fetch(new URL("/auth/desktop/redeem", origin).href, {
      method: "POST",
      redirect: "error",
      credentials: "include",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams({ install: token }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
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
