import { escapeHtml } from "../../plugins/chassis/src/http.ts";
import { sheetPath, type ConfirmOutcome, type ConfirmSheet } from "./confirmations.ts";
import { peopleCount } from "./rooms.ts";

type Sheet = Exclude<ConfirmSheet, { action: "moved" }> & { seal: string };

const LINK_ICON =
  '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>';

export const CONFIRM_PAGE = {
  icon: LINK_ICON,
  css: `  :root{--warning:#a66700}
  @media(prefers-color-scheme:dark){:root{--warning:#d29922}}
  .card{max-width:560px}
  .fact{margin:16px 0;background:var(--secondary);border:1px solid var(--border);border-radius:10px;padding:12px 14px;color:var(--text);white-space:pre-wrap}
  .fact small{display:block;color:var(--muted);font-size:12px;margin-bottom:4px;white-space:normal}
  .warn{margin:16px 0;border:1px solid color-mix(in srgb,var(--warning) 45%,transparent);background:color-mix(in srgb,var(--warning) 12%,transparent);color:var(--text);border-radius:10px;padding:12px 14px}
  fieldset{border:0;margin:0;padding:0;display:grid;gap:10px;min-width:0}
  legend{font-size:12.5px;font-weight:600;color:var(--muted);padding:0;margin-bottom:6px}
  .pick{display:flex;gap:10px;align-items:flex-start;font-size:14px;font-weight:400;color:var(--text)}
  .pick input{width:18px;min-height:18px;height:18px;margin:2px 0 0;padding:0;flex:none}
  .pick small{display:block;color:var(--muted);font-size:12px}
  textarea{width:100%;min-height:160px;padding:12px 14px;font:inherit;font-size:16px;color:var(--text);background:var(--bg);border:1px solid var(--input);border-radius:8px}
  button.quiet{background:transparent;color:var(--text);border-color:var(--border)}
  button.quiet:hover{background:var(--secondary);border-color:var(--border)}
  textarea:focus-visible{outline:2px solid var(--muted);outline-offset:2px}
  .card form{margin-top:16px}
  fieldset .warn{margin:0}
  a{color:inherit}`,
};

const sizeOf = new Intl.NumberFormat("en", {
  notation: "compact",
  style: "unit",
  unit: "byte",
  unitDisplay: "narrow",
});

const team = (sheet: Sheet): string =>
  sheet.sourceTeam
    ? `${escapeHtml(sheet.sourceTeam)} (${peopleCount(sheet.audience)})`
    : `${escapeHtml(sheet.sourceBot)}'s owner`;

const fact = (label: string, value: string): string =>
  `<div class="fact"><small>${escapeHtml(label)}</small>${escapeHtml(value)}</div>`;

const form = (sheet: Sheet, fields: string, primary: [string, string], quiet: [string, string]): string =>
  `<form method="post" action="${sheetPath(sheet.id)}">
<input type="hidden" name="seal" value="${escapeHtml(sheet.seal)}">
${fields}
<button type="submit" name="decision" value="${primary[0]}">${escapeHtml(primary[1])}</button>
<button type="submit" name="decision" value="${quiet[0]}" class="quiet" formnovalidate>${escapeHtml(quiet[1])}</button>
</form>`;

function sendSheet(sheet: Extract<Sheet, { action: "send" }>): string {
  const owner = sheet.targetOwner ? escapeHtml(sheet.targetOwner) : "its owner";
  const bot = escapeHtml(sheet.targetBot);
  return `<h1 id="title">Send this question to ${bot}?</h1>
<p>Asked through ${escapeHtml(sheet.sourceBot)}. Only the text below leaves your team.</p>
${fact("Your question, exactly as it will be sent", sheet.question)}
<p class="warn">${
    sheet.starts
      ? `${bot} belongs to people outside your team. If ${owner} approves, the two bots stay connected: this question is sent now, and ${team(sheet)} can ask ${bot} more questions until either side disconnects.`
      : `${bot} belongs to people outside your team. They will read this question, and their answer comes back to ${team(sheet)}.`
  }</p>
${form(sheet, "", ["send", sheet.starts ? "Request connection & send" : `Send to ${sheet.targetBot}`], ["cancel", "Don't send"])}`;
}

function connectSheet(sheet: Extract<Sheet, { action: "connect" }>): string {
  const source = escapeHtml(sheet.sourceBot);
  const target = escapeHtml(sheet.targetBot);
  const headings: Record<typeof sheet.state, string> = {
    requested: `${source} wants to connect to ${target}`,
    paused: `Review the connection with ${source}`,
    active: `How ${target} answers ${source}`,
    proposed: "",
    ended: "",
  };
  const keeps = sheet.state === "active";
  const auto = keeps && sheet.replyRule === "auto";
  const files = sheet.files
    .map((file) => {
      const shared = { current: " · shared now", changed: " · changed since you shared it", none: "" }[
        file.shared ?? "none"
      ];
      const ticked = keeps && file.shared === "current" ? " checked" : "";
      return `<label class="pick"><input type="checkbox" name="pin" value="${file.seq}:${escapeHtml(file.path)}"${ticked}><span>${escapeHtml(file.path)}<small>Version ${file.seq} · ${sizeOf.format(file.size)}${shared}</small></span></label>`;
    })
    .join("\n");
  return `<h1 id="title">${headings[sheet.state]}</h1>
<p>Requested by ${escapeHtml(sheet.requester)}. Replies go to ${team(sheet)}. The connection lasts until either side disconnects.</p>
${sheet.question === null ? "" : fact("Waiting question", sheet.question)}
${sheet.state === "paused" ? `<p class="warn">Who can read ${source}'s chat, or who owns ${target}, changed since this was approved. Nothing is sent until you approve replies reaching ${team(sheet)}.</p>` : ""}
${form(
  sheet,
  `<fieldset><legend>How should ${target} reply?</legend>
<label class="pick"><input type="radio" name="rule" value="ask"${auto ? "" : " checked"}><span>Ask me before replying<small>${target} drafts each answer and you approve the exact text.</small></span></label>
<label class="pick"><input type="radio" name="rule" value="auto"${files ? "" : " disabled"}${auto ? " checked" : ""}><span>Auto-reply from chosen files only<small>Answers come only from the files you tick below, at the version shown. Anything else waits for you.</small></span></label>
</fieldset>
<fieldset><legend>Files safe to share with ${team(sheet)}</legend>
<p class="warn">Text from every file you tick WILL be shared with ${team(sheet)} without asking you again. They cannot open the files themselves. If a file changes later, auto-reply stops using it until you approve the new version.</p>
${files || `<p>${target}'s Drive has no files yet. Add a file there to offer Auto-reply.</p>`}
</fieldset>`,
  ["connect", sheet.state === "active" ? "Save" : "Connect"],
  ["decline", sheet.state === "requested" ? "Decline" : "Disconnect"],
)}`;
}

function releaseSheet(sheet: Extract<Sheet, { action: "release" }>): string {
  const source = escapeHtml(sheet.sourceBot);
  const closed = sheet.sources.filter((file) => !file.pinned && !file.unread);
  const unread = sheet.sources.filter((file) => file.unread);
  const reasons: Record<NonNullable<typeof sheet.holdReason>, string> = {
    owner_review: "",
    not_covered: "The files you approved for auto-reply did not cover this question.",
    file_changed: "A file you approved for auto-reply changed, so it was not used automatically.",
    file_unread: "A file you approved for auto-reply could not be read, so nothing was answered automatically.",
  };
  const reason = sheet.holdReason ? reasons[sheet.holdReason] : "";
  return `<h1 id="title">Send this reply to ${source}?</h1>
<p>${escapeHtml(sheet.asker)} asked through ${source}. ${escapeHtml(reason)}</p>
${fact("Question", sheet.question)}
${
  closed.length
    ? `<p class="warn">This draft was written from ${closed.map((file) => `${escapeHtml(file.path)} (version ${file.seq})`).join(", ")}, which only your team can open. ${team(sheet)} cannot open ${closed.length === 1 ? "that file" : "those files"}, but anything from ${closed.length === 1 ? "it" : "them"} in the text below WILL be shared with ${team(sheet)} if you send.</p>`
    : ""
}
${
  unread.length
    ? `<p class="warn">The draft was written without ${unread.map((file) => `${escapeHtml(file.path)} (${file.unread === "not_text" ? "not a text file" : "too large to fit in one draft"})`).join(", ")}. Check the reply against ${unread.length === 1 ? "it" : "them"} before you send.</p>`
    : ""
}
${form(
  sheet,
  `<div class="field"><label for="reply">Reply, exactly as it will be sent</label>
<textarea id="reply" name="reply" required>${escapeHtml(sheet.draft)}</textarea></div>
<p>Approves this reply only. ${team(sheet)} can read it, and it cannot be unsent.</p>`,
  ["release", `Send reply to ${sheet.sourceBot}`],
  ["decline", "Don't send"],
)}`;
}

export function confirmSheetHtml(sheet: Sheet): string {
  if (sheet.action === "send") return sendSheet(sheet);
  return sheet.action === "connect" ? connectSheet(sheet) : releaseSheet(sheet);
}

export function confirmOutcomeHtml(outcome: ConfirmOutcome): string {
  const back =
    "back" in outcome && outcome.back ? `<p><a href="${escapeHtml(outcome.back)}">Review it again</a></p>` : "";
  return `<h1 id="title">${outcome.status === "done" ? "Done" : "Nothing was changed"}</h1>
<p>${escapeHtml(outcome.message)}</p>
${back}
<p class="help"><a href="/bots">Back to Bots</a></p>`;
}

export const CONFIRM_UNAVAILABLE_HTML = `<h1 id="title">Nothing to confirm here</h1>
<p>This request is not open for you. It may have been answered, withdrawn or meant for someone else.</p>
<p class="help"><a href="/bots">Back to Bots</a></p>`;
