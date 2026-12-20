import type { Starter } from "./list-page";
import { startChatWithDraft } from "./sessions";
import { brandName } from "./ui";

export interface Idea {
  icon: string;
  title: string;
  detail: string;
  prompt: string;
}

const SUBTITLES = {
  apps: (qm: string) =>
    `Real web apps ${qm} builds and hosts for you: dashboards, trackers, internal tools. Describe one and get a link your team can open.`,
  bots: (qm: string) =>
    `A bot is ${qm} given one job to own, like your outreach or your inbox. It keeps its own instructions, memory and logins, and works in the chats and channels you add it to.`,
  crons: (qm: string) => `Work ${qm} does on a schedule, whether or not you're around.`,
  skills: (qm: string) => `Show ${qm} how you like something done once, then call it by name in any chat.`,
  webhooks: (qm: string) => `Work ${qm} starts the moment something happens in another tool.`,
  memory: (qm: string) =>
    `What ${qm} has learned about you and your work, so you don't explain it twice. Edit or forget anything here.`,
  keychain: (qm: string) => `The accounts and keys ${qm} can use on your behalf, and who else may use them.`,
  files: (qm: string) => `Files you've given ${qm} and the ones it has made for you.`,
  loops: (qm: string) => `Standing queues of work ${qm} clears on its own, starting with a shadow run you review.`,
};

export function tabSubtitle(tab: keyof typeof SUBTITLES): string {
  return SUBTITLES[tab](brandName());
}

export const APP_IDEAS: Idea[] = [
  {
    icon: "📇",
    title: "Outreach tracker",
    detail: "Who you've contacted, who replied, what was said and when to follow up.",
    prompt:
      "Build me an app to track my outreach: who I've contacted, who replied, what we talked about and when to follow up. Fill it in from my email to start.",
  },
  {
    icon: "🗣️",
    title: "Customer call notes",
    detail: "Every customer conversation and its takeaways, with a page per contact.",
    prompt:
      "Build me an app for customer conversations: each call with its notes and takeaways, and a page per contact. Ask me where my call notes live today.",
  },
  {
    icon: "📈",
    title: "Metrics dashboard",
    detail: "Your key numbers pulled live from your own data, refreshed every morning.",
    prompt:
      "Build me a metrics dashboard app that pulls our key numbers live from our own data and refreshes every morning. Ask me where the numbers live before you start.",
  },
  {
    icon: "🩺",
    title: "Customer health",
    detail: "Each pilot or account with usage, deadlines and renewals, flagged when one falls behind.",
    prompt:
      "Build me a customer health app: each pilot or account with its usage, deadlines and renewal date, and a flag when one is falling behind. Ask me which accounts to start with.",
  },
  {
    icon: "🧪",
    title: "Prototype to demo",
    detail: "A working version of an idea to put in front of a customer this week.",
    prompt: "Build me a working prototype I can show a customer this week. Here is the idea: ",
  },
  {
    icon: "🗂️",
    title: "Results viewer",
    detail: "Benchmark runs, test results or logs in one place your team can browse.",
    prompt:
      "Build me an app where the team can browse our results: benchmark runs, test results or logs, newest first, with a page for each. Ask me where they are stored.",
  },
];

export const BOT_IDEAS: Idea[] = [
  {
    icon: "📣",
    title: "Outreach",
    detail: "Drafts emails and follow-ups in your voice and tracks who has replied.",
    prompt:
      "Own my outreach. Learn how I write from my sent email, draft first messages and follow-ups for me to approve, and keep track of who has replied and who is due a nudge.",
  },
  {
    icon: "📬",
    title: "Inbox triage",
    detail: "Clears the noise every hour and tells you twice a day what needs you.",
    prompt:
      "Check my inbox every hour. Archive newsletters and notifications, flag what needs a reply from me, and send me a short digest at 8am and 6pm.",
  },
  {
    icon: "🛠️",
    title: "Engineering dispatch",
    detail: "Picks up new tickets, starts the work and opens a pull request for review.",
    prompt:
      "Watch our issue tracker. When a ticket is ready to work, start a coding agent on it, open a pull request and post the link for review.",
  },
  {
    icon: "☀️",
    title: "Daily standup",
    detail: "Each morning in your team channel: what's done, what's next and who has what.",
    prompt:
      "Every weekday morning, post in our team channel what got done yesterday, what is planned today and who owns each item, and ask what is blocked.",
  },
  {
    icon: "🧠",
    title: "Team knowledge",
    detail: "Answers your team's questions from your docs, decisions and past chats.",
    prompt:
      "Be the place our team asks how things work here. Answer from our docs, past decisions and channel history, and say so when you don't know.",
  },
  {
    icon: "⏰",
    title: "Follow-ups",
    detail: "Notices when the ball is in your court and nudges you before it goes cold.",
    prompt:
      "Keep track of the conversations where I owe someone a reply or promised something, and remind me each afternoon before they go cold.",
  },
];

export const CRON_IDEAS: Idea[] = [
  {
    icon: "🎯",
    title: "Lead digest",
    detail: "The best new prospects for your product, every weekday morning.",
    prompt:
      "Every weekday at 8am, find the 10 best new leads for us and send them to me with why each one fits. Ask me who our customer is first.",
  },
  {
    icon: "☀️",
    title: "Morning brief",
    detail: "Today's meetings and the emails that need a reply, every weekday at 8.",
    prompt: "Every weekday at 8am, brief me on today's meetings and the emails that need a reply.",
  },
  {
    icon: "🔄",
    title: "CRM sync",
    detail: "Today's emails and messages with prospects, logged every evening.",
    prompt:
      "Every evening at 6pm, update our CRM with today's emails and messages with prospects. Ask me where the CRM lives first.",
  },
  {
    icon: "🔁",
    title: "Follow-up nudges",
    detail: "Who is waiting on a reply from you, each afternoon.",
    prompt: "Every weekday at 4pm, list the people waiting on a reply from me and the follow-ups I owe.",
  },
  {
    icon: "📰",
    title: "Industry digest",
    detail: "What launched and changed in your market this week, each Friday.",
    prompt:
      "Every Friday at 4pm, send me a digest of this week's launches, funding and news in our market. Ask me which market first.",
  },
  {
    icon: "📊",
    title: "Weekly numbers",
    detail: "Last week's signups and revenue against the week before, each Monday.",
    prompt:
      "Every Monday at 9am, send me last week's signups and revenue compared with the week before. Ask me where the numbers live.",
  },
];

export const SKILL_IDEAS: Idea[] = [
  {
    icon: "✍️",
    title: "How I write",
    detail: "Your tone and format for emails, updates and posts.",
    prompt: "Let's add a new skill: how I write emails and updates. I'll paste a few I've sent.",
  },
  {
    icon: "🐛",
    title: "Bug triage",
    detail: "The steps you follow when a bug report comes in.",
    prompt: "Let's add a new skill: how we triage a bug report, from reproducing it to filing and replying.",
  },
  {
    icon: "📑",
    title: "Weekly report",
    detail: "Where the numbers come from and how you want them laid out.",
    prompt: "Let's add a new skill: our weekly report, where each number comes from and how it's laid out.",
  },
];

export const WEBHOOK_IDEAS: Idea[] = [
  {
    icon: "🐙",
    title: "New GitHub issue",
    detail: "Labels it, checks for duplicates and replies with next steps.",
    prompt:
      "Set up a webhook: when a GitHub issue is opened in our repo, label it, check for duplicates and reply with next steps.",
  },
  {
    icon: "💳",
    title: "Failed payment",
    detail: "Drafts a note to the customer and tells you who is at risk.",
    prompt:
      "Set up a webhook: when a payment fails, draft a note to the customer for me to approve and tell me who is at risk.",
  },
  {
    icon: "📝",
    title: "Form submission",
    detail: "Researches the company and adds it to your pipeline.",
    prompt:
      "Set up a webhook: when someone submits our contact form, research their company and add them to our pipeline.",
  },
];

export const MEMORY_IDEAS: Idea[] = [
  {
    icon: "📥",
    title: "Import from ChatGPT or Claude",
    detail: "Bring over what another assistant knows about you. You review it before anything is kept.",
    prompt:
      "Bring over what my other AI assistants (ChatGPT, Claude) have saved about me. Show me what you found before you save anything.",
  },
  {
    icon: "🧭",
    title: "Say how you work",
    detail: "Your role, your company and how you like replies.",
    prompt: "Remember this about me and how I like to work: ",
  },
];

export function ideaStarters(
  ideas: Idea[],
  run: (idea: Idea) => void = (idea) => startChatWithDraft(idea.prompt),
): Starter[] {
  return ideas.map((idea) => ({ icon: idea.icon, title: idea.title, detail: idea.detail, run: () => run(idea) }));
}
