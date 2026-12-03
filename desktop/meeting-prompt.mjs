const promptLead = 60_000;
export const promptLinger = 5 * 60_000;
export const callApps = new Set(["Zoom", "Microsoft Teams", "FaceTime", "Webex"]);

export function scheduledPrompt(next, now, seen) {
  if (!next?.id || seen.has(next.id) || now >= next.start + promptLinger) return undefined;
  return { delay: Math.max(0, next.start - promptLead - now), hideAt: next.start + promptLinger };
}

export function callPrompt(app, event, now, seen) {
  if (event?.id && seen.has(event.id)) return undefined;
  return {
    key: event?.id ?? `call:${app}`,
    title: event?.title ?? (callApps.has(app) ? `${app} call` : `Call in ${app}`),
    ...(event?.title ? { detail: `On ${app}` } : {}),
    app,
    hideAt: now + promptLinger,
  };
}
