import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

export const countTempDirs = (prefix: string) => readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)).length;
