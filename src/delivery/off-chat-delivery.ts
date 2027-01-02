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
    const batch: EnqueueDeliveryInput[] = [];
    const primaryIndices: number[] = [];
    const webEntries: { index: number; input: EnqueueDeliveryInput; recipient: string; idempotencyKey: string }[] = [];
    const toWebHome = (input: EnqueueDeliveryInput, recipient: string, idempotencyKey: string) => {
      webEntries.push({ index: batch.length, input, recipient, idempotencyKey });
      batch.push(input);
    };
    for (const input of inputs) {
      primaryIndices.push(batch.length);
      const { destination } = input;
      if (destination.type !== "principal") {
        batch.push(input);
        continue;
      }
      const card = destination.webHome === true;
      const member = chatMember(destination.target);
      if (member) {
        batch.push({ ...input, destination: { ...destination, target: member.principalId } });
        if (card) toWebHome(input, destination.target, `web-home:${input.idempotencyKey}`);
      } else if (card || (await signsIn(destination.target))) {
        toWebHome(input, destination.target, input.idempotencyKey);
      } else {
        batch.push(input);
      }
    }
    const homeRef = (recipient: string) => `web:${recipient}:direct`;
    const recipients = [...new Set(webEntries.map((entry) => entry.recipient))];
    const homes = recipients.length
      ? await deps.sessions.ensureWebHomes(
          recipients.map((recipient) => ({
            threadRef: homeRef(recipient),
            scopeId: scopeId("personal", recipient),
            principalId: recipient,
          })),
        )
      : new Map<string, string>();
    for (const { index, input, recipient, idempotencyKey } of webEntries)
      batch[index] = {
        ...input,
        idempotencyKey,
        destination: withWebTranscriptText({ type: "web", target: homes.get(recipient) ?? homeRef(recipient) }),
      };
    const enqueued = await store.enqueueMany(batch);
    return primaryIndices.map((index) => enqueued[index]!);
  };
  return {
    ...store,
    enqueue: async (input) => (await enqueueMany([input]))[0]!,
    enqueueMany,
  };
}
