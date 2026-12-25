import { samePerson } from "../directory/person.ts";
import { interruptedReply } from "./merge-chat.ts";
import type { indexChoices } from "./merge-choices.ts";
import type { Exchange } from "./merge-presentation.ts";

export function exchangeContinuity(
  chat: Exchange,
  choices: Pick<ReturnType<typeof indexChoices>, "explicit" | "identifier">,
  ranges: ReadonlyMap<string, unknown>,
  actorId: string,
  opening: number,
  fresh: string | undefined,
) {
  const delivered = chat.posts.find((post) => post.opening === opening)?.deliveredSeq ?? 0;
  const sameSender =
    !chat.crossedSender && ![...chat.steers.values()].some((s) => s.seq > delivered && !samePerson(s.author, actorId));
  const { explicit, identifier } = choices;
  const verified = explicit && ranges.has(explicit) ? explicit : undefined;
  const check = ({ intervened, changed } = { intervened: false, changed: false }) => {
    const intact = sameSender && !intervened;
    if (changed && (!intact || chat.interrupted)) return interruptedReply;
    if (intact && !chat.overflow) {
      if (!chat.interrupted) return { agreement: chat.continuous, anchor: undefined, independent: false };
      if (fresh && (!explicit || explicit === fresh)) return { agreement: false, anchor: fresh, independent: false };
    }
    const identity = verified === identifier || (intact && !chat.truncated);
    if (!verified || !identity) return "the interrupted exchange needs a unique verified target";
    return { agreement: false, anchor: verified, independent: true };
  };
  const initial = check();
  if (typeof initial === "string") return initial;
  return { initial, check };
}
