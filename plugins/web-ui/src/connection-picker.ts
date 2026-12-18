import { html, nothing, render } from "lit";
import { Search, ArrowUpRight, Check, RefreshCw, TriangleAlert } from "lucide";
import { connectorLogo } from "./connector-logo";
import { icon } from "./icons";
import type { PickerState } from "./connection-preview";
import { matchesTerms, searchTerms } from "./text-search";

export interface ConnectionService {
  id: string;
  name: string;
  description: string;
  popularity: number;
  logoUrl?: string;
  connectUrl?: string;
  connected?: boolean;
  stale?: boolean;
  replaces?: string;
}

export function mountConnectionPicker(
  container: HTMLElement,
  services: ConnectionService[],
  onSelect: (service: ConnectionService) => void,
  state: PickerState = { query: "" },
  titled = true,
  popular = 6,
): void {
  let query = state.query;
  const sorted = [...services].sort((a, b) => b.popularity - a.popularity || a.name.localeCompare(b.name));
  function draw(): void {
    const words = searchTerms(query);
    const matches = sorted.filter((service) => matchesTerms(`${service.name} ${service.description}`, words));
    const shown = words.length ? matches : matches.slice(0, popular);
    render(
      html`<section class="connection-picker" aria-label="Connect your apps">
        ${
          titled
            ? html`<header class="connection-picker-header">
                <div>
                  <h3>Connect your apps</h3>
                </div>
              </header>`
            : nothing
        }
        <div class="connection-picker-caption" role="status" aria-live="polite">
          ${words.length ? `${matches.length} ${matches.length === 1 ? "app" : "apps"} found` : "Popular apps"}
        </div>
        <div class="connection-picker-grid">
          ${shown.map((service) => {
            let action = { label: `Connect ${service.name}`, mark: ArrowUpRight };
            if (service.replaces) action = { label: `Reconnect ${service.name}`, mark: RefreshCw };
            else if (service.stale)
              action = { label: `${service.name} needs new permissions. Add another account`, mark: TriangleAlert };
            else if (service.connected && service.connectUrl)
              action = { label: `${service.name} connected`, mark: Check };
            else if (service.connected)
              action = { label: `${service.name} connected. Add another account`, mark: Check };
            let state = "";
            if (service.stale) state = " stale";
            else if (service.connected) state = " connected";
            return html`<button
              type="button"
              class=${`connection-picker-app${state}`}
              ?disabled=${service.connected && !service.stale && Boolean(service.connectUrl)}
              aria-label=${action.label}
              @click=${() => onSelect(service)}
            >
              ${connectorLogo(service.id, service.logoUrl)}
              <span class="connection-picker-name">${service.name}</span>
              <span class="connection-picker-trailing">${icon(action.mark, 14)}</span>
            </button>`;
          })}
        </div>
        ${matches.length === 0 ? html`<p class="connection-picker-empty">No apps match “${query}”. Try another name.</p>` : nothing}
        <label class="connection-picker-search">
          ${icon(Search, 16)}
          <input
            type="search"
            aria-label="Search apps"
            placeholder=${`Search ${services.length} apps`}
            .value=${query}
            @input=${(event: Event) => {
              query = (event.target as HTMLInputElement).value;
              state.query = query;
              draw();
            }}
          />
        </label>
      </section>`,
      container,
    );
  }
  draw();
}
