import { writeFileSync } from "node:fs";
import { generateKeys } from "./update-signature.mjs";

const [file, id = `qm-desktop-${new Date().toISOString().slice(0, 10)}`] = process.argv.slice(2);
if (!file) throw new Error("usage: npm run update-keys -- <secret-file> [key-id]");
const keys = generateKeys(id);
writeFileSync(file, JSON.stringify(keys.secret) + "\n", { mode: 0o600, flag: "wx" });
console.log(JSON.stringify(keys.public, null, 2));
