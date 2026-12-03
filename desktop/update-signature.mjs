import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export const UPDATE_PLATFORM = "darwin-arm64";
const PURPOSE = "qm-desktop-update-v1";
const encoder = new TextEncoder();
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const unb64 = (text, label) => {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new Error(`${label} is not base64`);
  return new Uint8Array(Buffer.from(text, "base64"));
};

export function updateStatement({ version, url, sha256, size }) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("bad update version");
  if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("bad update url");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error("bad update sha256");
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("bad update size");
  return encoder.encode(JSON.stringify({ purpose: PURPOSE, platform: UPDATE_PLATFORM, version, url, sha256, size }));
}

export function loadPinnedKeys(file = new URL("./update-keys.json", import.meta.url)) {
  const { keys } = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(keys)) throw new Error("update-keys.json must hold a keys array");
  return keys.map((key) => ({
    id: String(key.id),
    ed25519: unb64(key.ed25519, `key ${key.id} ed25519`),
    mlDsa65: unb64(key.mlDsa65, `key ${key.id} mlDsa65`),
  }));
}

function checks(verify) {
  try {
    return verify() === true;
  } catch {
    return false;
  }
}

export function verifyUpdate(entry, signature, pinnedKeys) {
  if (!pinnedKeys.length) throw new Error("this build pins no update keys");
  if (!signature || typeof signature !== "object") throw new Error("update is unsigned");
  const key = pinnedKeys.find((candidate) => candidate.id === signature.keyId);
  if (!key) throw new Error(`update is signed by unpinned key ${String(signature.keyId)}`);
  const statement = updateStatement(entry);
  const ed = checks(() => ed25519.verify(unb64(signature.ed25519, "ed25519 signature"), statement, key.ed25519));
  const pq = checks(() => ml_dsa65.verify(unb64(signature.mlDsa65, "ML-DSA-65 signature"), statement, key.mlDsa65));
  if (!ed || !pq) throw new Error(`update signature rejected (ed25519 ${ed}, ML-DSA-65 ${pq})`);
}

export function signUpdate(entry, secret) {
  const statement = updateStatement(entry);
  return {
    keyId: secret.id,
    ed25519: b64(ed25519.sign(statement, unb64(secret.ed25519, "ed25519 secret"))),
    mlDsa65: b64(ml_dsa65.sign(statement, unb64(secret.mlDsa65, "ML-DSA-65 secret"))),
  };
}

export function generateKeys(id) {
  const ed = ed25519.keygen();
  const pq = ml_dsa65.keygen();
  return {
    secret: { id, ed25519: b64(ed.secretKey), mlDsa65: b64(pq.secretKey) },
    public: { id, ed25519: b64(ed.publicKey), mlDsa65: b64(pq.publicKey) },
  };
}
