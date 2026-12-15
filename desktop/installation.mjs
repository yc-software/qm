import { safeStorage } from "electron";
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

async function load(file) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("the keychain cannot encrypt it");
  const data = await readFile(file).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (data) {
    const key = safeStorage.decryptString(data);
    if (key.length !== 43) throw new Error("not a QM installation key");
    return key;
  }
  const key = randomBytes(32).toString("base64url");
  await writeFile(`${file}.tmp`, safeStorage.encryptString(key), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return key;
}

export function installationKeyStore(file) {
  let pending;
  return () =>
    (pending ??= load(file).catch((error) => {
      pending = undefined;
      console.error(`QM installation key at ${file} is unreadable`, error);
      throw new Error(`QM installation key is unreadable: ${error.code ?? error.message}`);
    }));
}
