import { personaSlackAccount, type Delivery } from "../types.ts";
import type { SurfaceAccount } from "../surfaces/contract.ts";

const NOT_ITS_MESSAGE = new Set(["cant_update_message", "cant_delete_message"]);
const NOT_IN_CONVERSATION = new Set(["not_in_channel", "channel_not_found"]);
const TAKES_NO_INVITES = "method_not_supported_for_channel_type";

export const ownAppRefusal = (code: string): boolean => NOT_ITS_MESSAGE.has(code) || NOT_IN_CONVERSATION.has(code);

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
    const { account: _itsOwnApp, ...unnamed } = d.destination;
    const shared = { ...d, destination: unnamed };
    let refused: string | undefined;
    await send(own, (code) => (refused = code));
    if (!refused) return;
    if (NOT_ITS_MESSAGE.has(refused)) return send(shared);
    const stillOut = await invite(d.destination.target, account);
    if (!stillOut) return send(own);
    if (stillOut === TAKES_NO_INVITES) return send(shared);
    return fail(
      d.id,
      `${refused}: the persona's own Slack app is not in that conversation and the shared bot could not add it (${stillOut}). Someone there can add it with /invite.`,
    );
  };
}
