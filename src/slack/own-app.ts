import { personaSlackAccount, type Delivery } from "../types.ts";
import type { SurfaceAccount } from "../surfaces/contract.ts";

export const NOT_IN_CONVERSATION = new Set(["not_in_channel", "channel_not_found"]);

export function ownAppFirst(
  connected: (accountId: string) => unknown,
  send: (d: Delivery, onRefused?: (code: string) => void) => Promise<void>,
  invite: (channel: string, app: SurfaceAccount) => Promise<string | undefined>,
  fail: (id: string, reason: string) => Promise<void>,
): (d: Delivery) => Promise<void> {
  const ownApp = (to: Delivery["destination"]): SurfaceAccount | undefined => {
    const inDm = to.type === "principal" ? to.threadTs : to.target.startsWith("D");
    if (inDm || to.identity || !to.persona) return undefined;
    const id = personaSlackAccount(to.persona.id);
    if (to.account) return to.account.id === id ? to.account : undefined;
    return !to.react && !to.pin && connected(id) ? { id } : undefined;
  };
  return async (d) => {
    const account = ownApp(d.destination);
    if (!account) return send(d);
    const own = { ...d, destination: { ...d.destination, account } };
    let refused: string | undefined;
    await send(own, (code) => (refused = code));
    if (!refused) return;
    const stillOut = await invite(d.destination.target, account);
    if (!stillOut) return send(own);
    return fail(
      d.id,
      `${refused}: the persona's own Slack app is not in that conversation and the shared bot could not add it (${stillOut}). Someone there can add it.`,
    );
  };
}
