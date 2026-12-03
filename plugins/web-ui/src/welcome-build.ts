import { html, nothing, type TemplateResult } from "lit";
import type { WelcomeApp, WelcomeBot, WelcomePage } from "../../chassis/src/suggested-activities.ts";
import { botAvatarTpl, botTintStyle } from "./bot-presence";

const BARS = [38, 62, 48, 80, 66, 92];

function appPreview(kind: WelcomeApp["kind"]): TemplateResult {
  if (kind === "dashboard") return html`${BARS.map((bar) => html`<i style=${`--bar:${bar}%`}></i>`)}`;
  if (kind === "tool") return html`<i></i><i></i>`;
  return html`<i></i><i></i><i></i>`;
}

function botTile(bot: WelcomeBot, onBot: (bot: WelcomeBot) => void): TemplateResult {
  return html`<button type="button" class="welcome-bot" @click=${() => onBot(bot)}>
    ${botAvatarTpl({ id: bot.name, icon: { kind: "emoji", value: bot.emoji } }, 36)}
    <span class="welcome-build-text"><b>${bot.name}</b><span title=${bot.mandate}>${bot.mandate}</span></span>
  </button>`;
}

function appTile(app: WelcomeApp, onPrompt: (prompt: string) => void): TemplateResult {
  return html`<button
    type="button"
    class="welcome-app"
    style=${botTintStyle({ id: app.title })}
    @click=${() => onPrompt(app.prompt)}
  >
    <span class="welcome-app-frame" aria-hidden="true"
      ><span class="welcome-app-chrome"><i></i><i></i><i></i></span
      ><span class="welcome-app-preview" data-kind=${app.kind}>${appPreview(app.kind)}</span></span
    >
    <span class="welcome-build-text"><b>${app.title}</b><span title=${app.description}>${app.description}</span></span>
  </button>`;
}

export function welcomeBuild(
  page: WelcomePage,
  company: string,
  on: { bot?: (bot: WelcomeBot) => void; prompt: (prompt: string) => void },
): TemplateResult | typeof nothing {
  const bots = on.bot ? page.bots : [];
  if (!bots.length && !page.apps.length) return nothing;
  const about = [
    bots.length ? `Bots own an outcome for ${company} and work in your Slack.` : "",
    page.apps.length ? "Apps are real software QM builds and runs, with live data and team sign-in." : "",
  ];
  const code = page.code;
  return html`<div class="welcome-section welcome-beat" style="--welcome-delay:1100ms">
      <h2>${bots.length ? `Bots${page.apps.length ? " and apps" : ""}` : "Apps"} for ${company}</h2>
      <p>${about.filter(Boolean).join(" ")}</p>
    </div>
    <div class="welcome-build welcome-beat" style="--welcome-delay:1100ms">
      ${bots.map((bot) => botTile(bot, on.bot!))} ${page.apps.map((app) => appTile(app, on.prompt))}
    </div>
    ${
      code
        ? html`<p class="welcome-code-line welcome-beat" style="--welcome-delay:1100ms">
            QM also writes code in your repo, like
            <button type="button" class="welcome-more-ideas" @click=${() => on.prompt(code.prompt)}>
              ${code.title.charAt(0).toLowerCase()}${code.title.slice(1)}</button
            >.
          </p>`
        : nothing
    }`;
}
