import { safeStorage } from "electron";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

async function load(file) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("the keychain cannot encrypt it");
  const data = await readFile(file).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (data)
    return createPrivateKey({
      key: Buffer.from(safeStorage.decryptString(data), "base64"),
      format: "der",
      type: "pkcs8",
    });
  const { privateKey } = generateKeyPairSync("ed25519");
  const sealed = safeStorage.encryptString(privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"));
  await writeFile(`${file}.tmp`, sealed, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return privateKey;
}

export function installationKeyStore(file) {
  let pending;
  const privateKey = () =>
    (pending ??= load(file).catch((error) => {
      pending = undefined;
      console.error(`QM installation key at ${file} is unreadable`, error);
      throw new Error(`QM installation key is unreadable: ${error.code ?? error.message}`);
    }));
  return {
    publicKey: async () => createPublicKey(await privateKey()).export({ format: "jwk" }).x,
    prove: async (message) =>
      sign(null, Buffer.from(`qm-desktop-installation:${message}`), await privateKey()).toString("base64url"),
  };
}
