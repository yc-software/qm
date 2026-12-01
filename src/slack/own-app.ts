import { isPersonaSlackAccount, personaSlackAccount, type Delivery } from "../types.ts";
import type { SurfaceAccount } from "../surfaces/contract.ts";

type To = Delivery["destination"];

const NOT_IN_CONVERSATION = new Set(["not_in_channel", "channel_not_found"]);

export function stepsAside(to: To, code: string): boolean {
  return Boolean(to.edit ?? to.delete) || NOT_IN_CONVERSATION.has(code);
}

export function ownAppFirst(
  connected: (accountId: string) => unknown,
  send: (d: Delivery, onRefused?: (code: string) => void) => Promise<void>,
): (d: Delivery) => Promise<void> {
  const ownApp = (to: To): SurfaceAccount | undefined => {
    const inDm = to.type === "principal" ? to.threadTs : to.target.startsWith("D");
    if (inDm || to.identity) return undefined;
    if (to.account) return isPersonaSlackAccount(to.account.id) ? to.account : undefined;
    if (to.react || to.pin || !to.persona) return undefined;
    const id = personaSlackAccount(to.persona.id);
    return connected(id) ? { id } : undefined;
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
