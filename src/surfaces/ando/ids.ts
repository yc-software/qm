import type { TenantSettings } from "../../tenants/settings.ts";
import { GenericChatHttpError } from "../generic-chat/client.ts";

export type AndoAgent = NonNullable<TenantSettings["ando"]>;

export function encodeAndoId(id: string): string {
  const hex = Buffer.from(id, "utf8").toString("hex");
  if (!hex || hex.startsWith("00")) throw new GenericChatHttpError(400, "ando: unusable id");
  return BigInt(`0x${hex}`).toString();
}

export function decodeAndoId(digits: string): string {
  const hex = BigInt(digits).toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex").toString("utf8");
}
