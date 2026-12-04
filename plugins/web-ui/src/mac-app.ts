import { html, type TemplateResult } from "lit";
import { Download } from "lucide";
import { withBase } from "./core-bridge";
import { icon } from "./icons";

export const MAC_APP_REQUIRES = "Requires Apple Silicon and macOS 13 or later.";

export function macAppDownload(kind: string, label = "Download for Mac"): TemplateResult {
  return html`<a
    class="btn mac-app-download ${kind}"
    href=${withBase("/api/desktop/download")}
    target="_blank"
    rel="noreferrer noopener"
  >
    ${icon(Download, 15)}<span>${label}</span>
  </a>`;
}
