import { webFetch, withBase } from "./core-bridge";
import { reportHandledError } from "./browser-errors";
import { answerEmbedder, showAppShare, tellEmbedder } from "./embedder";
import { appState, type Me } from "./shell-state";

const closeEmbed = (): void => tellEmbedder({ type: "qm:app-share-closed" });

export async function bootAppShare(params: URLSearchParams): Promise<void> {
  document.documentElement.classList.add("app-share-embed");
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector("dialog[open]")) closeEmbed();
  });
  const slug = params.get("slug");
  if (!slug) throw new Error("app-share opened without an app slug");
  let open: (() => void) | null = null;
  let asked = false;
  answerEmbedder("qm:app-share-open", () => (open ? open() : (asked = true)));
  const r = await webFetch(withBase("/me"));
  if (r.status === 401) return showAppShare();
  if (!r.ok) {
    const body = await r.text().catch((e: unknown) => `<body unreadable: ${String(e)}>`);
    throw new Error(`app-share: /me answered ${r.status} ${body}`);
  }
  const me = (await r.json()) as Me;
  appState.me = me;
  const { openShare } = await import("./share-dialog");
  open = () => {
    if (!document.querySelector("dialog[open]"))
      openShare(
        { type: "deploy", id: slug, title: params.get("name") || slug, owner: me.personalScope },
        {
          onChange: () => tellEmbedder({ type: "qm:app-check" }),
          onClose: closeEmbed,
        },
      ).catch((e: unknown) => reportHandledError("web-ui: app-share", e));
    showAppShare();
  };
  if (asked) open();
  else tellEmbedder({ type: "qm:app-share-warm" });
}
