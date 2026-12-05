import { Bot, Building2, UsersRound, type IconNode } from "lucide";
import type { SkillItem } from "./composer";
import { scopeGlyph, scopeTitle } from "./contexts";
import { personaName } from "./personas";
import { appState, orgName } from "./shell-state";
import { shelfKey } from "./skill-registry";
import { hashOf } from "./ui";

type Placed = Pick<SkillItem, "scope" | "scopeId">;

const SHELF_HUES = [150, 340, 200, 60];

export function placeOf(scopeId: string): Placed {
  return { scope: scopeId.split(":")[0] ?? "", scopeId };
}

export const scopeRef = (place: Placed): string => (place.scopeId ?? "").split(":").slice(1).join(":");

export function isOwnPlace(place: Placed): boolean {
  return place.scope === "personal" && place.scopeId === appState.me?.personalScope;
}

export function placeLabel(place: Placed): string {
  if (isOwnPlace(place)) return "Yours";
  if (place.scope === "org") return orgName("Organization");
  if (place.scope === "persona") return personaName(scopeRef(place));
  if (place.scope === "team") return `Team ${scopeRef(place)}`;
  if (place.scopeId && ["personal", "channel", "group"].includes(place.scope)) return scopeTitle(place.scopeId);
  return place.scope ? place.scope.charAt(0).toUpperCase() + place.scope.slice(1) : "Skills";
}

export function audienceLabel(place: Placed): string {
  if (isOwnPlace(place)) return "Only you";
  if (place.scope === "org") return `Everyone at ${orgName()}`;
  if (place.scope === "persona") return `Anyone using ${placeLabel(place)}`;
  if (place.scope === "personal") return placeLabel(place);
  return `Everyone in ${placeLabel(place)}`;
}

export function placeGlyph(place: Placed): IconNode {
  if (place.scope === "org") return Building2;
  if (place.scope === "persona") return Bot;
  if (place.scope === "team") return UsersRound;
  return scopeGlyph(place.scopeId ?? null);
}

export function placeTint(place: Placed): string {
  if (isOwnPlace(place)) return "--skill-hue:277;--skill-sat:1";
  if (place.scope === "org") return "--skill-hue:250;--skill-sat:0.12";
  return `--skill-hue:${SHELF_HUES[hashOf(shelfKey(place)) % SHELF_HUES.length]};--skill-sat:1`;
}
