const promptLead = 60_000;
export const promptLinger = 5 * 60_000;
export const meetingApps = [
  ["us.zoom.", "Zoom", true],
  ["com.microsoft.teams", "Microsoft Teams", true],
  ["com.apple.FaceTime", "FaceTime", true],
  ["com.apple.avconferenced", "FaceTime", true],
  ["com.cisco.webex", "Webex", true],
  ["Cisco-Systems.Spark", "Webex", true],
  ["com.tinyspeck.slackmacgap", "Slack"],
  ["com.hnc.Discord", "Discord"],
  ["net.whatsapp.WhatsApp", "WhatsApp"],
  ["desktop.WhatsApp", "WhatsApp"],
  ["com.google.Chrome", "Google Chrome"],
  ["com.microsoft.edgemac", "Microsoft Edge"],
  ["com.brave.Browser", "Brave"],
  ["company.thebrowser.Browser", "Arc"],
  ["company.thebrowser.dia", "Dia"],
  ["com.operasoftware.Opera", "Opera"],
  ["com.vivaldi.Vivaldi", "Vivaldi"],
  ["org.mozilla.firefox", "Firefox"],
];
export const callApps = new Set(meetingApps.filter(([, , call]) => call).map(([, name]) => name));

export function scheduledPrompt(next, now, seen) {
  if (!next?.id || seen.has(next.id) || now >= next.start + promptLinger) return undefined;
  return { delay: Math.max(0, next.start - promptLead - now), hideAt: next.start + promptLinger };
}

export function callPrompt(app, event, now, seen) {
  if (event?.id && seen.has(event.id)) return undefined;
  return {
    key: event?.id ?? `call:${app}`,
    title: event?.title ?? (callApps.has(app) ? `${app} call` : `Call in ${app}`),
    detail: event?.title ? `On ${app}` : "Now",
    app,
    hideAt: now + promptLinger,
  };
}
