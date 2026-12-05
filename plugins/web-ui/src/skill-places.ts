import { Bot, Building2, UsersRound, type IconNode } from "lucide";
import type { SkillItem } from "./composer";
import { scopeGlyph, scopeTitle } from "./contexts";
import { appState, personasState } from "./shell-state";
import { shelfHue, shelfKey } from "./skill-registry";

type Placed = Pick<SkillItem, "scope" | "scopeId">;

const orgName = (): string => appState.me?.companyName?.trim() || "your organization";

const scopeRef = (place: Placed): string => (place.scopeId ?? "").split(":").slice(1).join(":");

export function isOwnPlace(place: Placed): boolean {
  return place.scope === "personal" && place.scopeId === appState.me?.personalScope;
}

export function placeLabel(place: Placed): string {
  if (isOwnPlace(place)) return "Yours";
  if (place.scope === "org") return appState.me?.companyName?.trim() || "Organization";
  if (place.scope === "persona")
    return personasState.list.find((persona) => persona.id === scopeRef(place))?.name ?? "Bot";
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

export function placeHue(place: Placed): string {
  return `--skill-hue:${shelfHue(place.scope, shelfKey(place))}`;
}
