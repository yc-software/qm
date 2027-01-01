import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { EmbeddedJWK, jwtVerify } from "jose";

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
const { installationProver } = await import("../installation.mjs");
const temp = async () => path.join(await mkdtemp(path.join(tmpdir(), "qm-installation-")), "installation-key");
const read = async (proof) => {
  const { payload, protectedHeader } = await jwtVerify(proof, EmbeddedJWK, { algorithms: ["EdDSA"], typ: "dpop+jwt" });
  return { mac: protectedHeader.jwk.x, ...payload };
};

test("the key pair is created once, its private half sealed by the keychain, and a later launch proves the same Mac", async () => {
  const file = await temp();
  const first = await read(await installationProver(file)("https://qm.test/api/turn"));
  assert.deepEqual([first.htm, first.htu, first.mac.length], ["POST", "https://qm.test/api/turn", 43]);
  assert.match(await readFile(file, "utf8"), /^sealed:/);
  const later = await read(await installationProver(file)("https://qm.test/api/desktop/calls/c1/claim"));
  assert.deepEqual([later.mac, later.htu], [first.mac, "https://qm.test/api/desktop/calls/c1/claim"]);
  assert.notEqual(later.jti, first.jti);
});

test("without a keychain no key is kept, so the Mac never gets a standing grant", async () => {
  keychain.available = false;
  const file = await temp();
  await assert.rejects(installationProver(file)("https://qm.test/api/turn"), /cannot encrypt/);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  keychain.available = true;
});

test("an unreadable key keeps its file path in the Mac's own log, and a repaired file is used without a restart", async (t) => {
  const [file, good] = [await temp(), await temp()];
  await writeFile(file, "copied from another Mac");
  const prove = installationProver(file);
  const logged = t.mock.method(console, "error", () => {});
  await assert.rejects(prove("https://qm.test/api/turn"), {
    message: "QM installation key is unreadable: Error while decrypting the ciphertext",
  });
  assert.equal(logged.mock.calls[0].arguments[0], `QM installation key at ${file} is unreadable`);
  const { mac } = await read(await installationProver(good)("https://qm.test/api/turn"));
  await copyFile(good, file);
  assert.equal((await read(await prove("https://qm.test/api/turn"))).mac, mac);
});
