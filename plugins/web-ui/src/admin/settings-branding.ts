import { html } from "lit";
import { DEFAULT_GREETING } from "../shell-state.ts";
import { inputRow, savedSection } from "./setting-controls.ts";
import type { SettingsState } from "./settings.ts";

const fields = [
  [
    "accent",
    "branding-accent",
    "Accent color",
    "The highlight color across the web UI, admin, and portal.",
    "200px",
    0,
    "#4f46e5",
  ],
  [
    "markUrl",
    "branding-mark-url",
    "Brand icon",
    "An https image URL for the square image that stands in for the name in the top left. There is none unless you set one.",
    "420px",
    500,
    "https://example.com/icon.png",
  ],
  [
    "mark",
    "branding-mark",
    "Brand mark",
    "One or two characters, drawn as a badge in the icon's place instead.",
    "200px",
    2,
    "A",
  ],
  [
    "selfLabel",
    "branding-self-label",
    "Assistant label",
    "The assistant's name everywhere it introduces itself.",
    "320px",
    40,
    "Agent",
  ],
  [
    "orgName",
    "branding-org-name",
    "Organization name",
    "How the assistant refers to this org.",
    "320px",
    40,
    "Acme Corp",
  ],
  ["greeting", "branding-greeting", "Chat greeting", "The heading on a new, empty chat.", "420px", 0, DEFAULT_GREETING],
  [
    "supportSlackUrl",
    "branding-support-slack-url",
    "Help link",
    'An https Slack URL. "Message us on Slack" points here when this org runs out of included model budget.',
    "420px",
    500,
    "https://acme.slack.com/archives/C0123",
  ],
] as const;

export const brandingSection = (s: SettingsState) =>
  savedSection(
    "Branding",
    "branding",
    "How this org's surfaces look. Leave a field blank to use the deployment default.",
    [s],
    { branding: "Branding" },
    html`${fields.map(([key, id, title, note, width, max, placeholder]) =>
      inputRow({
        id,
        title,
        note,
        width,
        placeholder,
        type: key.endsWith("Url") ? "url" : "text",
        maxLength: max || undefined,
        value: s.draft[key] || "",
        set: (value) => s.change(key, value),
      }),
    )}`,
  );
