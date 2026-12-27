import { swallow } from "../../chassis/src/errors";
import { isPalette, themeCss, themeTokens, type Palette } from "./theme-import";

export type ThemeChoice = "light" | "dark" | "system" | "custom";
export type FontSizeChoice = "default" | "large" | "xlarge";

export const THEME_KEY = "theme";
export const CUSTOM_THEME_KEY = "theme:custom";
export const FONT_SIZE_KEY = "font-size";
const CUSTOM_THEME_STYLE_ID = "custom-theme";
const FONT_SIZE_SCALES: Record<FontSizeChoice, number> = { default: 1, large: 1.15, xlarge: 1.3 };

let watchesFontSize = false;

export function storedFontSize(): FontSizeChoice {
  try {
    const stored = localStorage.getItem(FONT_SIZE_KEY);
    if (stored === "large" || stored === "xlarge") return stored;
  } catch (error) {
    swallow("web-ui: read font size", error);
  }
  return "default";
}

export function applyStoredFontSize(): void {
  document.documentElement.style.setProperty("--font-boost", String(FONT_SIZE_SCALES[storedFontSize()]));
}

export function storeFontSize(choice: FontSizeChoice): void {
  try {
    if (choice === "default") localStorage.removeItem(FONT_SIZE_KEY);
    else localStorage.setItem(FONT_SIZE_KEY, choice);
  } catch (error) {
    swallow("web-ui: save font size", error);
  }
  applyStoredFontSize();
}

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
  if (!watchesFontSize) {
    watchesFontSize = true;
    window.addEventListener("storage", (event) => {
      if (event.key === null || event.key === FONT_SIZE_KEY) applyStoredFontSize();
    });
  }
  applyStoredFontSize();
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
