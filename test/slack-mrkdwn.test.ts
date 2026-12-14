import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeSlackEntities,
  toSlackMrkdwn,
  slackSectionBlocks,
  resolveMentionsInText,
  neutralizeMassMentions,
  neutralizeMentions,
  wireMentionKeys,
  setMentionIndex,
  inlineCode,
} from "../src/slack/lib.ts";
import { resolveMentions } from "../src/slack/mrkdwn.ts";

test("inlineCode clamps long text and neutralizes backticks", () => {
  const clamped = inlineCode("`echo hi`" + "y".repeat(60000));
  assert.ok(clamped.length <= 2005, `clamped to ${clamped.length} chars`);
  assert.match(clamped, /^`'echo hi'/);
  assert.match(clamped, /\.\.\.`$/);
});

test("decodeSlackEntities", () => {
  assert.equal(decodeSlackEntities("echo a &gt; b &amp;&amp; c"), "echo a > b && c");
});

test("toSlackMrkdwn: bold uses single * (the screenshot bug: **x** rendered literally)", () => {
  assert.equal(toSlackMrkdwn("**Git commands**"), "*Git commands*");
  assert.equal(toSlackMrkdwn("__also bold__"), "*also bold*");
  assert.equal(toSlackMrkdwn("**a** and **b**"), "*a* and *b*");
});

test("toSlackMrkdwn: italic uses _ ; bold-inside-text doesn't get mangled by the italic pass", () => {
  assert.equal(toSlackMrkdwn("*italic*"), "_italic_");
  assert.equal(toSlackMrkdwn("_already_"), "_already_");
  assert.equal(toSlackMrkdwn("use **bold** not *thin*"), "use *bold* not _thin_");
});

test("toSlackMrkdwn: strikethrough ~~x~~ → ~x~", () => {
  assert.equal(toSlackMrkdwn("~~gone~~"), "~gone~");
});

test("toSlackMrkdwn: links [text](url) → <url|text>, images too", () => {
  assert.equal(toSlackMrkdwn("see [GitHub](https://github.com)"), "see <https://github.com|GitHub>");
  assert.equal(toSlackMrkdwn("[plain](https://x.io)"), "<https://x.io|plain>");
  assert.equal(toSlackMrkdwn("![alt](https://x.io/a.png)"), "<https://x.io/a.png|alt>");
  assert.equal(toSlackMrkdwn("[`git restore`](https://x.io/r)"), "<https://x.io/r|`git restore`>");
  assert.equal(toSlackMrkdwn("[Foo](https://x.io/Foo_(bar))"), "<https://x.io/Foo_(bar)|Foo>");
  assert.equal(toSlackMrkdwn("\\[not a link](https://x.io)"), "\\[not a link](<https://x.io>)");
  assert.equal(toSlackMrkdwn("[\\[qm\\] fix](https://x.io/1)"), "<https://x.io/1|[qm] fix>");
  assert.equal(toSlackMrkdwn("[[qm] fix](https://x.io/2)"), "<https://x.io/2|[qm] fix>");
});

test("toSlackMrkdwn: bold-wrapped bare URL keeps the * outside the link (the device-code bug)", () => {
  assert.equal(
    toSlackMrkdwn("**https://example.awsapps.com/start/#/device**"),
    "*<https://example.awsapps.com/start/#/device>*",
  );
  assert.equal(toSlackMrkdwn("*https://x.io/#/y*"), "_<https://x.io/#/y>_");
  assert.equal(toSlackMrkdwn("__https://x.io/a__"), "*<https://x.io/a>*");
});

test("toSlackMrkdwn: bare URLs get explicit <> boundaries; trailing punctuation stays outside", () => {
  assert.equal(toSlackMrkdwn("see https://x.io/a."), "see <https://x.io/a>.");
  assert.equal(toSlackMrkdwn("(see https://x.io/a)"), "(see <https://x.io/a>)");
  assert.equal(toSlackMrkdwn("https://en.wikipedia.org/wiki/Foo_(bar)"), "<https://en.wikipedia.org/wiki/Foo_(bar)>");
  assert.equal(toSlackMrkdwn("https://x.io/a_b_c and *more*"), "<https://x.io/a_b_c> and _more_");
});

test("toSlackMrkdwn: already-explicit <url> tokens and URLs in code pass through untouched", () => {
  assert.equal(toSlackMrkdwn("<https://x.io|label> stays"), "<https://x.io|label> stays");
  assert.equal(toSlackMrkdwn("<https://x.io> stays"), "<https://x.io> stays");
  assert.equal(toSlackMrkdwn("run `curl https://x.io/raw**` now"), "run `curl https://x.io/raw**` now");
});

test("toSlackMrkdwn: headers become bold (mrkdwn has no headers in a text field)", () => {
  assert.equal(toSlackMrkdwn("# Title"), "*Title*");
  assert.equal(toSlackMrkdwn("### Deep\nbody"), "*Deep*\nbody");
  assert.equal(toSlackMrkdwn("## **Summary**"), "*Summary*");
  assert.equal(toSlackMrkdwn("# Hello **World**"), "*Hello World*");
});

test("toSlackMrkdwn: -, *, + bullets → •  ; ordered 1. lists are left alone", () => {
  assert.equal(toSlackMrkdwn("- one\n- two"), "• one\n• two");
  assert.equal(toSlackMrkdwn("* star\n+ plus"), "• star\n• plus");
  assert.equal(toSlackMrkdwn("1. first\n2. second"), "1. first\n2. second");
  assert.equal(toSlackMrkdwn("- **Auth** creds"), "• *Auth* creds");
});

test("toSlackMrkdwn: code spans and fenced blocks pass through untouched", () => {
  assert.equal(toSlackMrkdwn("run `git **status**` now"), "run `git **status**` now");
  const fenced = "```\n# not a header\n- not a bullet\n**not bold**\n```";
  assert.equal(toSlackMrkdwn(fenced), fenced);
  assert.equal(toSlackMrkdwn("**bold** then `code` then *it*"), "*bold* then `code` then _it_");
});

test("toSlackMrkdwn: leaves plain text, stray asterisks, and word_underscores alone", () => {
  assert.equal(toSlackMrkdwn("hello world"), "hello world");
  assert.equal(toSlackMrkdwn("2 * 3 * 4"), "2 * 3 * 4");
  assert.equal(toSlackMrkdwn("file_name_here"), "file_name_here");
  assert.equal(toSlackMrkdwn(""), "");
});

test("toSlackMrkdwn: horizontal rule line → a divider", () => {
  assert.equal(toSlackMrkdwn("above\n---\nbelow"), "above\n──────────\nbelow");
});

test("toSlackMrkdwn: GFM tables → aligned monospace block (Slack has no table syntax)", () => {
  assert.equal(
    toSlackMrkdwn("| Name | Score |\n|------|-------|\n| Alice | 91 |\n| Bo \\| Al | 7 |"),
    "```\nName    | Score\n--------+------\nAlice   | 91\nBo | Al | 7\n```",
  );
  assert.equal(toSlackMrkdwn("use a | b here"), "use a | b here");
  assert.equal(toSlackMrkdwn("```\n| x | y |\n```"), "```\n| x | y |\n```");
});

test("toSlackMrkdwn: a full agent reply (the screenshot) converts end-to-end", () => {
  const md = [
    "# GitHub access",
    "",
    "1. **Git commands** — I can run `git` directly.",
    "2. **GitHub API** — HTTP requests via [the REST API](https://api.github.com).",
    "",
    "- You provide *authentication*",
    "- Or repo URLs",
  ].join("\n");
  const out = toSlackMrkdwn(md);
  assert.ok(!out.includes("**"), "no leftover ** bold markers");
  assert.ok(!/^#/m.test(out), "no leftover # headers");
  assert.ok(!/\]\(/.test(out), "no leftover [text](url) links");
  assert.ok(out.includes("*Git commands*"), "bold converted");
  assert.ok(out.includes("<https://api.github.com|the REST API>"), "link converted");
  assert.ok(out.includes("`git`"), "inline code preserved");
  assert.ok(out.includes("• You provide _authentication_"), "bullet + italic converted");
});

test("slackSectionBlocks splits long replies below Slack's section limit", () => {
  const blocks = slackSectionBlocks("x".repeat(7_000));
  assert.equal(blocks.length, 3);
  assert.ok(blocks.every((block) => (block.text as { text: string }).text.length <= 2_900));
});

test("resolveMentionsInText: plain, labeled, unknown, multiple", () => {
  const lookup = (id: string): string | undefined => ({ U1: "jordan", U2: "avery" })[id];
  assert.equal(resolveMentionsInText("hey <@U1>", lookup), "hey @jordan");
  assert.equal(resolveMentionsInText("hey <@U1|Jordan Label>", lookup), "hey @Jordan Label");
  assert.equal(resolveMentionsInText("ping <@U9>", lookup), "ping @U9");
  assert.equal(resolveMentionsInText("ping <@U9|Nobody>", lookup), "ping @Nobody");
  assert.equal(resolveMentionsInText("<@U1> and <@U2> and <@U3>", lookup), "@jordan and @avery and @U3");
  assert.equal(resolveMentionsInText("no mentions", lookup), "no mentions");
});

test("toSlackMrkdwn disarms encoded mass mentions outside code, leaves real mentions alone", () => {
  assert.equal(
    toSlackMrkdwn("ping <!here> and <!channel|channel> and <!EVERYONE>"),
    "ping @\u200bhere and @\u200bchannel and @\u200beveryone",
  );
  assert.equal(
    toSlackMrkdwn("hey <@U123>, <!subteam^S0B123> and @team — typed @here is inert"),
    "hey <@U123>, <!subteam^S0B123> and @team — typed @here is inert",
  );
  assert.equal(
    toSlackMrkdwn("code stays verbatim: `<!here>` and\n```\nnotify '<!channel>'\n```"),
    "code stays verbatim: `<!here>` and\n```\nnotify '<!channel>'\n```",
  );
});

test("neutralizeMassMentions only touches the encoded broadcast forms", () => {
  assert.equal(neutralizeMassMentions("<!here> <!here|here> <!Channel>"), "@\u200bhere @\u200bhere @\u200bchannel");
  assert.equal(
    neutralizeMassMentions("@here @channel me@here.com <!date^1234^{ago}|then>"),
    "@here @channel me@here.com <!date^1234^{ago}|then>",
  );
});

test("armUserMentions: plain @name arms to <@id> via toSlackMrkdwn", () => {
  setMentionIndex(
    new Map([
      ["ankit", "U111"],
      ["alex", "U222"],
      ["alex morgan", "U222"],
      ["ren", "U888"],
      ["renée", "U999"],
    ]),
  );
  try {
    assert.equal(toSlackMrkdwn("thanks @ankit!"), "thanks <@U111>!");
    assert.equal(toSlackMrkdwn("@Alex Morgan said so"), "<@U222> said so");
    assert.equal(toSlackMrkdwn("cc @alex can you look"), "cc <@U222> can you look");
    assert.equal(toSlackMrkdwn("ping @unknown-person"), "ping @unknown-person");
    assert.equal(toSlackMrkdwn("email me a@ankit.com"), "email me a@ankit.com");
    assert.equal(toSlackMrkdwn("`@ankit` and ```\n@ankit\n```"), "`@ankit` and ```\n@ankit\n```");
    assert.equal(toSlackMrkdwn("already <@U111> encoded"), "already <@U111> encoded");
    assert.equal(toSlackMrkdwn("see https://medium.com/@ankit/post"), "see <https://medium.com/@ankit/post>");
    assert.equal(toSlackMrkdwn("install @ankit/shared please"), "install @ankit/shared please");
    assert.equal(toSlackMrkdwn("[ping @ankit](https://x.com)"), "<https://x.com|ping @ankit>");
    assert.equal(toSlackMrkdwn("**@ankit** owns it"), "*<@U111>* owns it");
    assert.equal(toSlackMrkdwn("_@ankit_ too"), "_<@U111>_ too");
    assert.equal(toSlackMrkdwn("ping @Renée about it"), "ping <@U999> about it");
    assert.equal(toSlackMrkdwn("hi @Ankit Gupta Sharma Rao"), "hi @Ankit Gupta Sharma Rao");
    assert.equal(toSlackMrkdwn("hi @Ankit Torres"), "hi @Ankit Torres");
  } finally {
    setMentionIndex(new Map());
  }
});

test("armUserMentions: reserved broadcast names never arm", () => {
  setMentionIndex(new Map([["here", "U911"]]));
  try {
    assert.equal(toSlackMrkdwn("hey @here look"), "hey @here look");
    assert.equal(toSlackMrkdwn("<!here> look"), "@​here look");
  } finally {
    setMentionIndex(new Map());
  }
});

test("tilde fences are stashed like backtick fences, contents unconverted", () => {
  assert.equal(toSlackMrkdwn("~~~\n**not bold** [x](y)\n~~~"), "```\n**not bold** [x](y)\n```");
  assert.equal(toSlackMrkdwn("~~~python\nprint('hi')\n~~~"), "```python\nprint('hi')\n```");
});

test("a tilde fence quoting backtick fences is kept verbatim", () => {
  const md = "~~~\nUse ```bash\nls\n``` to fence\n~~~";
  assert.equal(toSlackMrkdwn(md), md);
});

test("strikethrough tildes are not mistaken for fences", () => {
  assert.equal(toSlackMrkdwn("~~gone~~ stays strike"), "~gone~ stays strike");
});

test("a reformatted table too big for one section is chunked without splitting the fence open", () => {
  const rows = Array.from({ length: 200 }, (_, i) => `| cell ${i} | ${"x".repeat(30)} |`).join("\n");
  const md = "| head | data |\n|---|---|\n" + rows;
  const blocks = slackSectionBlocks(toSlackMrkdwn(md));
  assert.ok(blocks.length > 1, "the table spans several sections");
  for (const b of blocks) {
    const t = (b as { text: { text: string } }).text.text;
    assert.ok(t.length <= 2_900);
    assert.equal(
      (t.match(/```/g) ?? []).length % 2,
      0,
      `section leaves a fence dangling: ${JSON.stringify(t.slice(0, 60))}`,
    );
  }
});

test("pathological tilde inputs stay linear-time and unmangled", () => {
  const unclosed = "~~~x\n".repeat(8_000);
  const t0 = performance.now();
  const out = toSlackMrkdwn(unclosed);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1_000, `pathological input took ${Math.round(elapsed)}ms`);
  assert.equal(out, unclosed, "openers with no closer anywhere stay verbatim");

  const many = Array.from({ length: 500 }, (_, i) => `~~~\nblock ${i} **kept**\n~~~`).join("\n\n");
  const converted = toSlackMrkdwn(many);
  assert.ok(!converted.includes("~~~"), "every closed tilde fence converts");
  assert.ok(converted.includes("block 499 **kept**"), "fence bodies are untouched");
});

test("an unclosed backtick fence after a tilde fence leaves the tail verbatim", () => {
  assert.equal(toSlackMrkdwn("~~~\na\n~~~\nthen ``` dangling"), "```\na\n```\nthen ``` dangling");
});

test("wire mentions can be disarmed wholesale or only for the identities another author wrote", () => {
  const text = "hey <@U1|ada> and <@U2>, <!here> <!channel|channel> <!subteam^S9|@eng> <!subteam^S8>";
  assert.equal(neutralizeMentions(text), "hey @ada and @U2, @\u200bhere @\u200bchannel @eng @S8");
  assert.deepEqual([...wireMentionKeys("<@U1|ada> <!HERE> <!subteam^S9|@eng> <@U1>")], ["@u1", "!here", "!subteam^s9"]);
  assert.equal(
    neutralizeMentions(text, wireMentionKeys("<@U2> <!here>")),
    "hey <@U1|ada> and @U2, @\u200bhere <!channel|channel> <!subteam^S9|@eng> <!subteam^S8>",
  );
});

test("a label-less wire mention is disarmed to the person's name when the directory knows it", () => {
  setMentionIndex(new Map([["ada", "U1"]]));
  try {
    assert.equal(neutralizeMentions("hi <@U1> and <@U2>"), "hi @ada and @U2");
  } finally {
    setMentionIndex(new Map());
  }
});

test("pathological inline markdown and mention floods stay linear-time", () => {
  const brackets = ["[".repeat(60_000), "\\[".repeat(60_000), "[\\]".repeat(60_000), "[a]".repeat(60_000)];
  const untouched = [...brackets, "**a ".repeat(25_000), "~~~~" + "\t\t~~x".repeat(12_000)];
  const heading = "#\tx" + "\t".repeat(60_000) + "\tx\n";
  const started = performance.now();
  for (const text of untouched) assert.equal(toSlackMrkdwn(text), text);
  const forged = Array.from({ length: 40 }, (_, i) => "`" + `\u0000${i}\u0000`.repeat(2) + "`").join(" ");
  assert.equal(toSlackMrkdwn(forged), forged.replaceAll("\u0000", ""));
  assert.equal(toSlackMrkdwn(heading), `*${heading.slice(2, -1)}*\n`);
  assert.equal(neutralizeMentions("<@UU|".repeat(12_000)), `${"@UU".repeat(11_999)}<@UU|`);
  assert.equal(neutralizeMassMentions("<!here|".repeat(8_000)), `${"@\u200bhere".repeat(7_999)}<!here|`);
  assert.equal(
    resolveMentionsInText("<@U1|".repeat(12_000), () => undefined),
    `${"@U1".repeat(11_999)}<@U1|`,
  );
  assert.equal(resolveMentions("<@U1|".repeat(12_000), new Map([["U1", "ann"]])), `${"@ann".repeat(11_999)}<@U1|`);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `pathological inline markdown took ${Math.round(elapsed)}ms`);
});

test("a mention token nested inside another token's label cannot re-form a live mention", () => {
  assert.equal(toSlackMrkdwn("<!here|<!channel>>"), "@\u200bhere@\u200bchannel>");
  assert.equal(neutralizeMassMentions("<!channel|<!here|x>>"), "@\u200bchannel@\u200bhere>");
  assert.equal(neutralizeMentions("<@U123|<@U456>>"), "@U123@U456>");
  assert.equal(
    resolveMentionsInText("<@U1|<@U2>>", () => undefined),
    "@U1@U2>",
  );
  assert.equal(neutralizeMentions("<<@U123>> <<@U4|x>>"), "@U123> @x>");
  assert.equal(toSlackMrkdwn("<<!channel>>"), "@\u200bchannel>");
  assert.equal(neutralizeMentions("<<<<<".repeat(5_000) + "<@U9>"), "@U9", "an opener run is consumed whole");
  assert.equal(
    neutralizeMassMentions("<!heresy> <!here|label <!date^1^{date}|then>"),
    "<!heresy> @\u200bhere<!date^1^{date}|then>",
  );
});

test("toSlackMrkdwn: a link label never swallows an earlier bracket, and closing hashes leave headings", () => {
  assert.equal(toSlackMrkdwn("see [[x](http://a)"), "see [<http://a|x>");
  assert.equal(toSlackMrkdwn("# Title ##"), "*Title*");
  assert.equal(toSlackMrkdwn("## Sub ## "), "*Sub*");
  assert.equal(toSlackMrkdwn("# C#"), "*C#*");
});

test("bare URL tail trimming stays linear-time on a flood of closing brackets", () => {
  const flood = `see http://x.y/a${")".repeat(20_000)}`;
  const started = performance.now();
  const out = toSlackMrkdwn(flood);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `bracket flood took ${Math.round(elapsed)}ms`);
  assert.equal(out, `see <http://x.y/a>${")".repeat(20_000)}`);
  assert.equal(toSlackMrkdwn("(see http://x.y/a(b)) ok"), "(see <http://x.y/a(b)>) ok");
});
