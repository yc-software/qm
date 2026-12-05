import { orgDisplayName } from "../../chassis/src/app-access.ts";
import { api, withBase } from "./core-bridge";
import { openShareDialog, type ShareView } from "./share-dialog";
import { appState } from "./shell-state";

type ShareAudience = "internal" | "external";

interface ShareState {
  share: { token: string; audience: ShareAudience } | null;
}

export function openSessionShare(id: string, title: string): Promise<void> {
  const endpoint = `/api/sessions/${encodeURIComponent(id)}/share`;
  let audience: ShareAudience = "internal";
  const view = (): ShareView => ({
    public: audience === "external",
    grantees: audience === "internal" ? [{ scope: "org", permission: "read" }] : [],
  });
  return openShareDialog({
    noun: "conversation",
    title,
    owner: appState.me?.personalScope ?? "",
    link: "",
    load: async () => ({
      ...view(),
      offers: { org: true, public: true, restricted: false, people: false, manage: false, email: false },
    }),
    send: async (change) => {
      audience = change.public ? "external" : "internal";
      return view();
    },
    note: (level) =>
      level === "public"
        ? "Anyone on the internet with the link can read it as it is now. Check what you're sharing."
        : `Anyone at ${orgDisplayName(appState.me?.companyName)} with the link can read it as it is now.`,
    copyLink: async () => {
      const { share } = await api<ShareState>(endpoint, { method: "POST", body: JSON.stringify({ audience }) });
      if (!share) throw new Error("Could not create the link.");
      return new URL(withBase(`/share/${share.audience}/${share.token}`), location.origin).href;
    },
  });
}
