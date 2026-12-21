import "./stable-markdown";
import { html, type TemplateResult } from "lit";
import { normalizePlainTextFences } from "./text-code";
import { escapeLoneDollars } from "./markdown-dollars";

export function markdown(
  text: string,
  isStreaming = false,
  streamingBaseline = "",
  { media = true } = {},
): TemplateResult {
  return html`<qm-markdown
    dir="auto"
    .media=${media}
    .isStreaming=${isStreaming}
    .streamingBaseline=${escapeLoneDollars(normalizePlainTextFences(streamingBaseline))}
    .content=${escapeLoneDollars(normalizePlainTextFences(text))}
  ></qm-markdown>`;
}
