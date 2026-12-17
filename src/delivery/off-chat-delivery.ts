import type { DeliveryStore, EnqueueDeliveryInput } from "./delivery-store.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { isTrustedSubject, personIds, personKey } from "../directory/person.ts";
import { withWebTranscriptText } from "../reach/reach.ts";
import { scopeId } from "../types.ts";

export function withOffChatRecipients<T extends DeliveryStore>(
  store: T,
  deps: {
    directory: Pick<DirectoryStore, "getMany">;
    sessions: Pick<SessionStore, "ensureWebHomes">;
    signInMembers: () => Promise<DirectoryMember[]>;
  },
): T {
  const enqueueMany: DeliveryStore["enqueueMany"] = async (inputs) => {
    if (!inputs.length) return [];
    const principalTargets = [
      ...new Set(
        inputs.filter((input) => input.destination.type === "principal").map((input) => input.destination.target),
      ),
    ];
    if (!principalTargets.length) return store.enqueueMany(inputs);
    const lookupIds = [...new Set(principalTargets.flatMap((id) => [id, ...personIds(id)]))];
    const members = await deps.directory.getMany(lookupIds);
    const chatMember = (id: string) =>
      [id, ...personIds(id)]
        .map((key) => members.get(key))
        .find((member): member is DirectoryMember => member !== undefined);
    let signInKeys: Set<string> | undefined;
    const signsIn = async (id: string) => {
      const ids = [id, ...personIds(id)];
      if (ids.some(isTrustedSubject)) return true;
      if (!signInKeys)
        signInKeys = new Set((await deps.signInMembers()).map((member) => personKey(member.principalId)));
      return ids.some((candidate) => signInKeys!.has(personKey(candidate)));
    };
    type Planned =
      | { kind: "direct"; input: EnqueueDeliveryInput }
      | { kind: "member"; input: EnqueueDeliveryInput; cardRecipient?: string }
      | { kind: "webHome"; input: EnqueueDeliveryInput; recipient: string };
    const planned: Planned[] = [];
    const webHomeRecipients = new Set<string>();
    for (const input of inputs) {
      const { destination } = input;
      if (destination.type !== "principal") {
        planned.push({ kind: "direct", input });
        continue;
      }
      const card = destination.webHome === true;
      const member = chatMember(destination.target);
      if (member) {
        if (card) webHomeRecipients.add(destination.target);
        planned.push({
          kind: "member",
          input: { ...input, destination: { ...destination, target: member.principalId } },
          ...(card ? { cardRecipient: destination.target } : {}),
        });
        continue;
      }
      if (card || (await signsIn(destination.target))) {
        webHomeRecipients.add(destination.target);
        planned.push({ kind: "webHome", input, recipient: destination.target });
        continue;
      }
      planned.push({ kind: "direct", input });
    }
    const homes = webHomeRecipients.size
      ? await deps.sessions.ensureWebHomes(
          [...webHomeRecipients].map((recipient) => ({
            threadRef: `web:${recipient}:direct`,
            scopeId: scopeId("personal", recipient),
            principalId: recipient,
          })),
        )
      : new Map<string, string>();
    const webHomeEntry = (
      input: EnqueueDeliveryInput,
      recipient: string,
      idempotencyKey: string,
    ): EnqueueDeliveryInput => ({
      ...input,
      idempotencyKey,
      destination: withWebTranscriptText({ type: "web", target: homes.get(recipient) ?? `web:${recipient}:direct` }),
    });
    const batch: EnqueueDeliveryInput[] = [];
    const primaryIndices: number[] = [];
    for (const item of planned) {
      primaryIndices.push(batch.length);
      if (item.kind === "direct") {
        batch.push(item.input);
      } else if (item.kind === "member") {
        batch.push(item.input);
        if (item.cardRecipient)
          batch.push(webHomeEntry(item.input, item.cardRecipient, `web-home:${item.input.idempotencyKey}`));
      } else {
        batch.push(webHomeEntry(item.input, item.recipient, item.input.idempotencyKey));
      }
    }
    const enqueued = await store.enqueueMany(batch);
    return primaryIndices.map((index) => enqueued[index]!);
  };
  return {
    ...store,
    enqueue: async (input) => (await enqueueMany([input]))[0]!,
    enqueueMany,
  };
}
