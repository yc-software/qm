import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

const keychain = { available: true };
mock.module("electron", {
  namedExports: {
    safeStorage: {
      isEncryptionAvailable: () => keychain.available,
      encryptString: (text) => Buffer.from(`sealed:${text}`),
      decryptString: (data) => {
        if (!data.toString().startsWith("sealed:")) throw new Error("Error while decrypting the ciphertext");
        return data.toString().slice(7);
      },
    },
  },
});
const { installationKeyStore } = await import("../installation.mjs");

test("the installation key is created once, sealed by the keychain, and read back by a later launch", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "qm-installation-")), "installation-key");
  const key = await installationKeyStore(file)();
  assert.equal(key.length, 43);
  assert.equal(await readFile(file, "utf8"), `sealed:${key}`);
  assert.equal(await installationKeyStore(file)(), key);
});

test("without a keychain no key is kept, so the Mac never gets a standing grant", async () => {
  keychain.available = false;
  const file = path.join(await mkdtemp(path.join(tmpdir(), "qm-installation-")), "installation-key");
  await assert.rejects(installationKeyStore(file)(), /cannot encrypt/);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  keychain.available = true;
});

test("an unreadable key keeps its file path in the Mac's own log, and a repaired file is used without a restart", async (t) => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "qm-installation-")), "installation-key");
  await writeFile(file, "copied from another Mac");
  const installation = installationKeyStore(file);
  const logged = t.mock.method(console, "error", () => {});
  await assert.rejects(installation(), {
    message: "QM installation key is unreadable: Error while decrypting the ciphertext",
  });
  assert.equal(logged.mock.calls[0].arguments[0], `QM installation key at ${file} is unreadable`);
  await writeFile(file, `sealed:${"k".repeat(43)}`);
  assert.equal(await installation(), "k".repeat(43));
});
