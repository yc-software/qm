import { scopeId, type ScopeId } from "../types.ts";
import type { PersonaService } from "./persona-service.ts";

interface PersonaOwners {
  personas?: Pick<PersonaService, "list">;
  managesScope(principalId: string, scope: ScopeId): Promise<boolean>;
}

type Refusal<Code extends string> = { ok: false; code: Code; message: string };

export async function personaOwner(
  app: PersonaOwners,
  capability: { actorId: string; destination?: { persona?: { id: string } } },
  persona: string | null | undefined,
  inDm: boolean,
  what: string,
): Promise<ScopeId | undefined | Refusal<"bad_request" | "forbidden">> {
  if (typeof persona === "string")
    return persona.trim()
      ? personaHome(app, capability.actorId, persona, what)
      : { ok: false, code: "bad_request", message: "persona must be a non-empty name/id or null" };
  const worn = capability.destination?.persona?.id;
  if (persona === null || !inDm || !worn) return undefined;
  const home = scopeId("persona", worn);
  return (await app.managesScope(capability.actorId, home)) ? home : undefined;
}

async function personaHome(
  app: PersonaOwners,
  actorId: string,
  ref: string,
  what: string,
): Promise<ScopeId | Refusal<"forbidden">> {
  const listed = await app.personas?.list(actorId);
  if (listed?.status !== "ok")
    return {
      ok: false,
      code: "forbidden",
      message:
        listed?.status === "disabled"
          ? `personas are not enabled for you, so a persona can't own this ${what}`
          : `couldn't look up your personas (${listed?.status ?? "personas unavailable"})`,
    };
  const named = listed.value.filter((p) => p.name.trim().toLowerCase() === ref.trim().toLowerCase());
  const persona =
    listed.value.find((p) => p.id === ref || scopeId("persona", p.id) === ref) ??
    (named.length === 1 ? named[0] : undefined);
  if (!persona)
    return {
      ok: false,
      code: "forbidden",
      message: named.length
        ? `more than one of your personas is named "${ref}" — pass one id: ${named.map((p) => p.id).join(", ")}`
        : `you have no access to a persona "${ref}"`,
    };
  const home = scopeId("persona", persona.id);
  if (await app.managesScope(actorId, home)) return home;
  return {
    ok: false,
    code: "forbidden",
    message: `only owners and write holders of the persona ${persona.name} can give it a ${what} — an owner can grant write on its page`,
  };
}
