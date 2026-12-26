import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDigestPinned } from "./config.ts";
import type { ServiceName } from "./services.ts";

interface ImageManifest {
  sandboxBase: string;
  services: Record<string, string>;
}

const readSibling = <T>(rel: string): T => {
  const direct = fileURLToPath(new URL(rel, import.meta.url));
  const path = existsSync(direct) ? direct : fileURLToPath(new URL(`../${rel}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as T;
};

const loadManifest = (): ImageManifest => readSibling<ImageManifest>("../manifest.json");

const cliPackage = (): { name: string; version: string } => readSibling("../package.json");

export function cliPackageName(): string {
  return cliPackage().name;
}

export function cliVersion(): string {
  return cliPackage().version;
}

export function manifestRef(service: ServiceName): string {
  const m = loadManifest();
  const ref = m.services[service];
  if (!ref) throw new Error(`no image manifest entry for service "${service}"`);
  return immutableRef(ref, service);
}

export function isPlaceholderRef(ref: string): boolean {
  return ref.split("/")[0]!.endsWith(".invalid");
}

export function sandboxBaseRef(): string {
  return immutableRef(loadManifest().sandboxBase, "sandbox base");
}

function immutableRef(ref: string, name: string): string {
  if (!isDigestPinned(ref)) throw new Error(`image manifest entry for ${name} is not digest-pinned`);
  return ref;
}
