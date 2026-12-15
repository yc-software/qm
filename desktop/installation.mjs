import { safeStorage } from "electron";
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

async function persist(file, key) {
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(key) : JSON.stringify({ key });
  await writeFile(`${file}.tmp`, data, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

async function load(file) {
  const data = await readFile(file).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!data) {
    const key = randomBytes(32).toString("base64url");
    await persist(file, key);
    return key;
  }
  const key = data[0] === 0x7b ? JSON.parse(data.toString("utf8")).key : safeStorage.decryptString(data);
  if (typeof key !== "string" || key.length !== 43) throw new Error("not a QM installation key");
  return key;
}

export function installationKeyStore(file) {
  let pending;
  return () =>
    (pending ??= load(file).catch((error) => {
      pending = undefined;
      throw new Error(`QM installation key at ${file} is unreadable: ${error.message}`, { cause: error });
    }));
}
