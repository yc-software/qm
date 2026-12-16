import { readFile, rm } from "node:fs/promises";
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

export async function defaultWorkspace(appPath) {
  try {
    return instanceUrl(JSON.parse(await readFile(path.join(appPath, "workspace.json"), "utf8")).url);
  } catch (error) {
    if (error.code !== "ENOENT") console.error("QM bundled workspace was ignored:", error.message);
    return undefined;
  }
}
