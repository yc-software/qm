import "./stable-markdown";
import { html, type TemplateResult } from "lit";
import { normalizePlainTextFences } from "./text-code";
import { escapeLoneDollars } from "./markdown-dollars";

export function markdown(
  text: string,
  isStreaming = false,
  streamingBaseline = "",
  drafts?: { source: string; editable: boolean; sends: string },
): TemplateResult {
  return html`<qm-markdown
    dir="auto"
    .isStreaming=${isStreaming}
    .streamingBaseline=${escapeLoneDollars(normalizePlainTextFences(streamingBaseline))}
    .drafts=${drafts?.editable === true}
    .draftSource=${drafts?.source ?? ""}
    .draftSends=${drafts?.sends ?? ""}
    .content=${escapeLoneDollars(normalizePlainTextFences(text))}
  ></qm-markdown>`;
}
