import { isPalette, themeCss, themeTokens, type Palette } from "./theme-import";

export type ThemeChoice = "light" | "dark" | "system" | "custom";

export const THEME_KEY = "theme";
export const CUSTOM_THEME_KEY = "theme:custom";
const CUSTOM_THEME_STYLE_ID = "custom-theme";

export function storedTheme(): ThemeChoice {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
    if (stored === "custom" && storedCustomTheme()) return stored;
  } catch {
    void 0;
  }
  return "system";
}

export function storedCustomTheme(): Palette | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CUSTOM_THEME_KEY) ?? "null");
    return isPalette(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function applyStoredTheme(): void {
  const choice = storedTheme();
  const custom = choice === "custom" ? storedCustomTheme() : null;
  const root = document.documentElement;
  let styleEl = document.getElementById(CUSTOM_THEME_STYLE_ID);
  if (custom) {
    const tokens = themeTokens(custom);
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = CUSTOM_THEME_STYLE_ID;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = themeCss(tokens);
    root.classList.toggle("dark", tokens.dark);
    return;
  }
  styleEl?.remove();
  const dark = choice === "system" ? window.matchMedia("(prefers-color-scheme: dark)").matches : choice === "dark";
  root.classList.toggle("dark", dark);
}
