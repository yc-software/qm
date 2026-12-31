import { personOrOwningBot } from "../auth/capability-token.ts";
import { samePerson } from "../directory/person.ts";
import { currentVersionOf, type AppVersion, type PublishedApp } from "./deploy-store.ts";

export interface AppChange {
  botActor?: boolean;
  publisherAuthority?: boolean | (() => Promise<boolean>);
}

export type DeployAccessErrorCode =
  "not_found" | "forbidden" | "external_sharing_disabled" | "public_links_unavailable" | "unknown_connector";

export class DeployAccessError extends Error {
  readonly code: DeployAccessErrorCode;
  constructor(code: DeployAccessErrorCode, message: string) {
    super(message);
    this.name = "DeployAccessError";
    this.code = code;
  }
}

export function createAppChangePolicy(
  withdrawLoan: (app: PublishedApp, actor: string | undefined, detail: string) => Promise<void>,
) {
  async function assertAppActor(d: PublishedApp, actorId: string | undefined, change: AppChange) {
    if (
      change.botActor &&
      (!actorId ||
        !(await personOrOwningBot({ actorId, botActor: true }, async () => samePerson(d.createdBy, actorId), d)))
    )
      throw new DeployAccessError("forbidden", `not authorized to manage app: ${d.name ?? d.id}`);
  }

  async function prepareVersion(
    d: PublishedApp,
    actor: string | undefined,
    change: AppChange,
    replacement = false,
    target?: AppVersion,
  ) {
    await assertAppActor(d, actor, change);
    const authority = change.publisherAuthority;
    const publisher =
      !change.botActor &&
      samePerson(actor, d.createdBy) &&
      (typeof authority === "function" ? await authority() : authority === true);
    const botActor = !!(
      change.botActor ||
      target?.botActor ||
      (currentVersionOf(d)?.botActor && !(publisher && replacement))
    );
    const beforeApply = async () => {
      if (!publisher || botActor)
        await withdrawLoan(d, actor, "withdrawn: version changed without publisher authority");
    };
    return { botActor, beforeApply };
  }

  return { assertAppActor, prepareVersion };
}
