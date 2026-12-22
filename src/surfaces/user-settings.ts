import { DEFAULT_LIVE_VOICE, LIVE_VOICES } from "../voice/voice.ts";

export const INBOX_FILTERS = ["human", "all", "triaged"] as const;

type UserSetting = { key: string; label: string; default: unknown } & (
  { kind: "boolean" } | { kind: "enum"; values: readonly string[] } | { kind: "string-list" }
);

export const USER_SETTINGS: readonly UserSetting[] = [
  {
    key: "always-steer",
    kind: "boolean",
    default: false,
    label: "A message sent while QM is working steers the running turn (true) or queues for after it (false).",
  },
  {
    key: "pin-latest-prompt",
    kind: "boolean",
    default: true,
    label: "Pin the latest message at the top of the transcript.",
  },
  { key: "open-new-chat", kind: "boolean", default: false, label: "Open QM on a new chat instead of the last one." },
  {
    key: "live-voice",
    kind: "enum",
    values: LIVE_VOICES.map((voice) => voice.id),
    default: DEFAULT_LIVE_VOICE,
    label: `Voice for live voice calls: ${LIVE_VOICES.map((voice) => `${voice.id} (${voice.description})`).join(", ")}.`,
  },
  {
    key: "inbox-filter",
    kind: "enum",
    values: INBOX_FILTERS,
    default: "human",
    label: "Inbox shows only people (human), everything (all), or only conversations needing a reply (triaged).",
  },
  { key: "inbox-loops", kind: "string-list", default: [], label: "Ids of the loops whose items the Inbox shows." },
];

export function userSettingError(key: string, value: unknown): string | null {
  const setting = USER_SETTINGS.find((s) => s.key === key);
  if (!setting) return `unknown setting; GET /v1/ui-state lists them: ${USER_SETTINGS.map((s) => s.key).join(", ")}`;
  if (setting.kind === "boolean" && typeof value !== "boolean") return `${key} takes true or false`;
  if (setting.kind === "enum" && !setting.values.includes(value as string))
    return `${key} takes one of ${setting.values.join(", ")}`;
  if (setting.kind === "string-list" && !(Array.isArray(value) && value.every((v) => typeof v === "string")))
    return `${key} takes a list of strings`;
  return null;
}
