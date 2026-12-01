import type { DeliveryStore, EnqueueDeliveryInput } from "./delivery-store.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { isTrustedSubject, personIds, personKey } from "../directory/person.ts";
import { scopeId } from "../types.ts";

export function withOffChatRecipients<T extends DeliveryStore>(
  store: T,
  deps: {
    directory: Pick<DirectoryStore, "getMany">;
    sessions: Pick<SessionStore, "getOrCreateByThread" | "addParticipant">;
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
    const homes = new Map<string, string>();
    const webHomeInput = async (
      input: EnqueueDeliveryInput,
      recipient: string,
      idempotencyKey: string,
    ): Promise<EnqueueDeliveryInput> => {
      let threadRef = homes.get(recipient);
      if (!threadRef) {
        const home = await deps.sessions.getOrCreateByThread(
          `web:${recipient}:direct`,
          "dm",
          scopeId("personal", recipient),
          undefined,
          "web",
        );
        await deps.sessions.addParticipant(home.id, recipient);
        threadRef = home.threadRef;
        homes.set(recipient, threadRef);
      }
      return {
        ...input,
        idempotencyKey,
        destination: { type: "web", target: threadRef, webTranscript: { kind: "reply" } },
      };
    };
    const batch: EnqueueDeliveryInput[] = [];
    const primaryIndices: number[] = [];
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
        if (card) batch.push(await webHomeInput(input, destination.target, `web-home:${input.idempotencyKey}`));
        continue;
      }
      if (card || (await signsIn(destination.target))) {
        batch.push(await webHomeInput(input, destination.target, input.idempotencyKey));
        continue;
      }
      batch.push(input);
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
