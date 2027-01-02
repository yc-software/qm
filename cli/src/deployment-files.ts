export function isDeploymentJunkFile(name: string): boolean {
  return name === ".DS_Store" || name === "Thumbs.db" || name.startsWith("._");
}

export function isProbablyBinary(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true;
  return !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);
}
