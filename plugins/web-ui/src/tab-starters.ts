import type { StarterTab } from "../../chassis/src/suggested-activities.ts";
import type { Idea } from "./list-page";
import { startChatWithDraft } from "./sessions";
import { appState } from "./shell-state";

export const draftIdea = (idea: Idea): void => startChatWithDraft(idea.prompt);

const APP_IDEAS: Idea[] = [
  {
    icon: "📨",
    title: "Outreach console",
    detail:
      "One drafted message per person, in a queue. Edit, hit Send, and it tracks replies and writes the follow-ups.",
    prompt:
      "Build me an outreach console. Take the list of people below, research each one, and draft a short first message in my voice (learn it from my sent email). Show the drafts as a queue: I edit one, click Send, and you send it from my email in the background. Never send anything I haven't clicked. Track who replied, draft a follow-up after 4 days of silence, and use my edits to write the next drafts better. The people, or a description of who to find: ",
  },
  {
    icon: "💸",
    title: "Investor pipeline",
    detail:
      "Every investor you've emailed or met: stage, what they asked for, next step. Built from your inbox, not typed in.",
    prompt:
      "Build me an investor pipeline app from my email and calendar. Go back 90 days and list every investor I've talked to: firm, partner, who introduced us, stage (intro, first meeting, follow-up, diligence, committed, passed), check size if they named one, what they asked for, last contact and the next step. Put anyone I owe a reply at the top and mark anyone silent for 7 days. Give each row a button that drafts the follow-up for me to approve, and resync from my inbox every morning.",
  },
  {
    icon: "🎯",
    title: "Lead scorer",
    detail:
      "Paste a list of companies. Each one is researched, scored against your best customers and ranked, with the reason.",
    prompt:
      "Build me a lead scorer. First work out who our best customers are from my email and our website, and show me the scoring rules you'd use. Then, for each company in the list below, research it (size, what it sells, recent hiring, funding and news), score it 0 to 100 against those rules with a two-line reason, and name the right person to contact. Show a table sorted by score that I can filter, correct and export, and change the rules when I overrule a score. The list: ",
  },
  {
    icon: "🔬",
    title: "Results viewer",
    detail: "Your benchmark runs, evals or test logs on one page the team can browse, with failures grouped by cause.",
    prompt:
      "Build me an app where the team can browse our results (benchmark runs, evals, test or hardware logs). Newest run first, each with its key numbers, a pass or fail mark and a link to the raw output. Add a page per run, a side-by-side comparison of any two runs, and failures grouped by likely cause. Load everything that exists today and pick up new runs on its own. The results live here: ",
  },
  {
    icon: "🧪",
    title: "Prototype to demo",
    detail:
      "Describe the product in a paragraph. Get a link where the main flow really works, to show a customer tomorrow.",
    prompt:
      "Build me a working prototype I can put in front of a customer tomorrow. Make the main flow really work end to end with realistic sample data, not a mockup, and make it look like a finished product. Give me a link I can share and a two-minute script for demoing it. The idea: ",
  },
  {
    icon: "📈",
    title: "Revenue and usage, live",
    detail:
      "Revenue, signups and active users read straight from Stripe and your database, with where this month will land.",
    prompt:
      "Build me a live numbers page: revenue (new, expansion, churned), signups, activation and weekly active users, each with week-over-week change and a 12-week chart, plus a projection of where this month ends. Read it straight from Stripe and our database and refresh it every hour. List our ten most active accounts with who to contact at each. Tell me which read-only access you need to start.",
  },
];

const BOT_IDEAS: Idea[] = [
  {
    icon: "💰",
    title: "Fundraising",
    detail:
      "Keeps your round moving: logs every investor conversation, drafts the follow-ups, and says each morning who to chase.",
    prompt:
      "You run my fundraise. Keep one pipeline of every investor conversation, built from my email and calendar: firm, partner, stage, what they asked for, last contact, next step. Update it twice a day from new mail and meetings. Each morning tell me, in under ten lines, who I owe a reply, who has been silent for a week and deserves a nudge, and which investor meetings are today, with a short brief on each. Draft every reply and follow-up in my voice for me to approve; never send or schedule anything yourself. When an investor I don't know writes in, research them before I answer: fund size, usual check, recent deals, and whether they back a competitor. After each investor call, ask me how it went and record their objections.",
  },
  {
    icon: "📣",
    title: "Outbound sales",
    detail:
      "Finds people who fit, drafts first messages and follow-ups in your voice, and sends only what you approve.",
    prompt:
      "You run our outbound. First learn who our best customers are from my email and our website, and confirm the profile with me. Then each weekday find 15 new people who match it, research each one, and draft a first message in my voice that opens with something specific to them. Queue the drafts for my approval and send only what I approve. Follow up after 3 and 7 days of silence, and never write to someone who asked us to stop. Keep a tracker of everyone contacted, with status and the last thing said. Tell me as soon as someone replies, with a suggested answer. Each Friday report how many were sent, replied and booked, and which opening lines worked.",
  },
  {
    icon: "🔎",
    title: "Research desk",
    detail:
      "Brings you vetted leads every week and watches competitors, pricing and your market. Never contacts anyone.",
    prompt:
      "You are our research desk. Every week deliver 50 vetted leads that fit our ideal customer, each with the right contact, the evidence they have the problem we solve, and a suggested angle; skip anyone already in our tracker. Every weekday check our competitors' sites, changelogs, pricing pages, job posts and press, plus news and regulation in our market, and report only what changed and why it matters to us, with links. Keep a running list of the objections and questions prospects raise. You never contact anyone; you hand leads and findings to me.",
  },
  {
    icon: "🛠️",
    title: "Bug fixer",
    detail:
      "Takes bug reports from your tracker or team channel, reproduces them, and opens a tested pull request for review.",
    prompt:
      "You fix bugs in our codebase. When a bug is reported in our issue tracker or our team channel, reproduce it first, find the cause, write the fix with a test that fails without it, run the full test suite, and open a pull request. Reply where the bug was reported with the link, the cause in two lines and how you verified the fix. Never push to main or merge; a person reviews every change. If you can't reproduce it, say exactly what you tried and what you need.",
  },
  {
    icon: "🤝",
    title: "Customer onboarding",
    detail: "Owns one customer's rollout: knows every thread, tracks what each side owes, and drafts the next update.",
    prompt:
      "You own the onboarding of one customer. Read every email, call note and document we have with them and keep a single page current: their setup, the people involved, what we promised and by when, what they owe us, open questions and risks. Each weekday morning tell me what is due or slipping, and draft the next update or reply to them for me to approve. After every call, update the page and list the follow-ups. Never write to the customer yourself. The customer: ",
  },
  {
    icon: "✍️",
    title: "Posts in your voice",
    detail:
      "Drafts your X and LinkedIn posts and replies from what you shipped and what your market is saying. You post.",
    prompt:
      "You run my X and LinkedIn. Learn my voice from my past posts: short, plain, nothing that reads as written by an AI. Each weekday morning give me three post drafts, drawn from what we shipped, what customers told us and what our market is talking about today, plus five posts from people in our field worth replying to, each with a drafted reply. Check every number against a source and don't repeat an angle from the last week. Each Monday, review what I posted, what did well and why, and adjust. You never post; I do.",
  },
];

const CRON_IDEAS: Idea[] = [
  {
    icon: "☀️",
    title: "Morning brief",
    detail:
      "Before your first meeting: who you're seeing and why, the overnight email that needs you, and what's due this week.",
    prompt:
      "Every weekday at 7:30am, send me a morning brief in under 15 lines, most important first. Cover today's meetings (who I'm meeting, our history and what I should get out of it), the email and messages since yesterday evening that need my reply (skip newsletters and automated mail) with a suggested answer for each, and anything due in the next 3 days. If nothing needs me, say so in one line.",
  },
  {
    icon: "🔄",
    title: "Pipeline sync",
    detail:
      "Twice a day, reads your new email and meetings and updates your investor or sales tracker, so it's never stale.",
    prompt:
      "Every day at 8am and 6pm, sync my pipeline from my email and calendar. Read everything since the last run, match each conversation to the right investor or customer in my tracker without creating duplicates, update the stage, add a dated note of what was said, and set the next step. Add a new row only for a real conversation. Never send anything. Tell me in 3 to 6 lines what changed and who is now waiting on me; if nothing changed, stay silent. My tracker is: ",
  },
  {
    icon: "🎯",
    title: "Leads from the last 24 hours",
    detail:
      "Each morning: the people whose posts, job listings or news say they need you now, with an opening line for each.",
    prompt:
      "Every weekday at 8am, find new leads from the last 24 hours: people and companies whose posts, job listings, funding or news show they have the problem we solve. Give me up to 8, each with a source link, the person to contact and a one-line opening that isn't a pitch. Keep a list of everyone you've shown me so you never repeat one, and end with the single most useful thing to do today. If nothing is worth my time, say so in one line.",
  },
  {
    icon: "📊",
    title: "Daily revenue",
    detail:
      "Each morning from Stripe: yesterday's revenue, who signed up and who cancelled, and where the month is heading.",
    prompt:
      "Every day at 8am, read Stripe and tell me yesterday's revenue, the customers who signed up, upgraded or cancelled (by name), month-to-date against the same day last month, and where this month will end, with the assumptions behind the projection. Flag any failed payment from a customer paying more than $500 a month. Never count a failed read as zero; if you can't reach Stripe, say so.",
  },
  {
    icon: "✍️",
    title: "Three posts, drafted",
    detail:
      "Each morning, three posts in your voice from what you shipped and what your market is arguing about today.",
    prompt:
      "Every weekday at 9am, draft three posts for me in my voice (learn it from my past posts): one from something we shipped or learned this week, one reacting to today's news in our market, and one built on a number or story from a customer. Check every number against a source and don't repeat an angle from the last 7 days; one strong idea beats three weak ones. Add five posts worth replying to, with a drafted reply for each.",
  },
  {
    icon: "👀",
    title: "Watch a page",
    detail:
      "Checks every hour and speaks only when something changes: a competitor's pricing, a new listing, an announcement.",
    prompt:
      "Every hour, check the pages below and tell me only when something changes: a new announcement, a price or plan change, a new job post, or something coming back in stock. Say what changed, quote the before and after, link the source and say why it matters to us. Remember what you've already reported so I never hear the same thing twice, and stay silent when nothing changed. Watch: ",
  },
];

const SKILL_IDEAS: Idea[] = [
  {
    icon: "✍️",
    title: "Write like me",
    detail: "It studies what you've already sent. Every draft after that sounds like you, and nothing like an AI.",
    prompt:
      "how I write. Read my last 50 sent emails and my recent posts and work out my voice: sentence length, how I open and sign off, the words and punctuation I use and never use, and how my tone changes between customers, investors and my team. Show me the rules with three before-and-after examples, then use them for every draft you write for me.",
  },
  {
    icon: "📥",
    title: "Vet an inbound investor",
    detail: "When an investor writes in: who they are, their usual check, recent deals, and a reply drafted for you.",
    prompt:
      "what to do when an investor emails me out of the blue. Read the whole message, research the firm and the partner (fund size, usual check and stage, recent investments, whether they back a competitor), tell me in five lines whether to take the meeting, draft my reply, and log them in my investor pipeline either way.",
  },
  {
    icon: "🚢",
    title: "Ship it our way",
    detail:
      "Your branch names, required checks, review and deploy steps, so 'ship it' means the same thing every time.",
    prompt:
      "how we ship code. Read our repo's contributing docs, CI config and the last 20 merged pull requests and work out our rules: branch and commit naming, which tests and checks must pass, what a pull request description includes, who reviews, and how we deploy and confirm it worked. Write them down, show me, and follow them whenever I say ship it. Never merge without a person's review.",
  },
];

const WEBHOOK_IDEAS: Idea[] = [
  {
    icon: "🚨",
    title: "A build broke",
    detail: "When CI fails on main, finds the commit that did it and opens the fix before anyone has looked.",
    prompt:
      "Set up a webhook for our CI: when a run fails on main, read the logs, find the commit and the change that broke it, and tell me in three lines what failed and why. If the fix is clear, open a pull request with it and a passing run; if it's a flaky test, say so and show the evidence. Never push to main.",
  },
  {
    icon: "🤖",
    title: "A test run failed",
    detail:
      "Your test rig or product reports each failure as it happens. You get them grouped by cause, with what's new today.",
    prompt:
      "Set up a webhook our test rig (or our product) can post to whenever a run fails, with what failed and why. Log every event, group failures by cause as they come in, and tell me straight away when a failure is new or when one cause passes five in a day. Each evening send a digest: attempts, failures by task and cause, what's new compared with yesterday, and one suggested next step. Show me the URL and an example request to send.",
  },
  {
    icon: "🐛",
    title: "An issue was filed",
    detail: "A new issue in your tracker becomes a reproduced bug and a tested pull request, linked back on the issue.",
    prompt:
      "Set up a webhook for new issues in our tracker. When one is filed, decide whether it's a bug or a request. For a bug, reproduce it, write the fix with a test, open a pull request and comment on the issue with the link and the cause. For a request, reply with a short plan and wait for a yes. Never merge.",
  },
];

const MEMORY_IDEAS: Idea[] = [
  {
    icon: "📥",
    title: "Import from ChatGPT or Claude",
    detail: "Bring over what your other assistants already know about you. You approve each fact before it's kept.",
    prompt:
      "Bring over what ChatGPT and Claude have saved about me. Tell me exactly what to export or paste from each, then show me the facts you'd keep, grouped by topic, and let me strike any before you save them.",
  },
  {
    icon: "🧭",
    title: "Brief it on your company",
    detail:
      "It reads your site and inbox, tells you what it believes, and asks only about the gaps. You never explain twice.",
    prompt:
      "Learn my company so you never have to ask again. First read our website and my recent email and tell me what you already believe: what we make, who buys it, who's on the team and what each person owns, and what we're trying to hit this quarter. Then ask me only what you couldn't work out, one question at a time, and save what I confirm. Finish by showing me everything you saved.",
  },
];

const BUILT_IN: Record<StarterTab, Idea[]> = {
  apps: APP_IDEAS,
  bots: BOT_IDEAS,
  crons: CRON_IDEAS,
  skills: SKILL_IDEAS,
  webhooks: WEBHOOK_IDEAS,
  memory: MEMORY_IDEAS,
};

export function ideasFor(tab: StarterTab): Idea[] {
  return appState.me?.welcome?.tabs?.[tab] ?? BUILT_IN[tab];
}
