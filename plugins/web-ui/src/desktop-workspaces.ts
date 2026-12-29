import { reportHandledError } from "./browser-errors";

type AccountMenu = (point: { x: number; y: number }) => Promise<void>;

export function openDesktopAccountMenu(anchor: Element): boolean {
  const accountMenu = (globalThis as { window?: { qmDesktop?: { accountMenu?: AccountMenu } } }).window?.qmDesktop
    ?.accountMenu;
  if (!accountMenu) return false;
  const rect = anchor.getBoundingClientRect();
  accountMenu({ x: rect.left, y: rect.top }).catch((e: unknown) => reportHandledError("web-ui: account menu", e));
  return true;
}
