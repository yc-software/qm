import { personaSlackAccount, type Delivery } from "../types.ts";
import type { SurfaceAccount } from "../surfaces/contract.ts";

type To = Delivery["destination"];

const NOT_IN_CONVERSATION = new Set(["not_in_channel", "channel_not_found"]);
const NOT_ITS_MESSAGE = new Set(["cant_update_message", "cant_delete_message"]);

export function stepsAside(to: To, code: string): boolean {
  return NOT_IN_CONVERSATION.has(code) || (Boolean(to.edit ?? to.delete) && NOT_ITS_MESSAGE.has(code));
}

export function ownAppFirst(
  connected: (accountId: string) => unknown,
  send: (d: Delivery, onRefused?: (code: string) => void) => Promise<void>,
): (d: Delivery) => Promise<void> {
  const ownApp = (to: To): SurfaceAccount | undefined => {
    const inDm = to.type === "principal" ? to.threadTs : to.target.startsWith("D");
    if (inDm || to.identity || !to.persona) return undefined;
    const id = personaSlackAccount(to.persona.id);
    if (to.account) return to.account.id === id ? to.account : undefined;
    return !to.react && !to.pin && connected(id) ? { id } : undefined;
  };
  return async (d) => {
    const account = ownApp(d.destination);
    if (!account) return send(d);
    let refused: string | undefined;
    await send({ ...d, destination: { ...d.destination, account } }, (code) => (refused = code));
    if (!refused) return;
    const { account: _itsOwnApp, ...to } = d.destination;
    const rewrites = to.edit ?? to.delete;
    return send({ ...d, destination: rewrites ? to : { ...to, ownAppRefused: refused } });
  };
}
