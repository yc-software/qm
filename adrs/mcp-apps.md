# MCP Apps for inline tool cards in web chat

We're trying to run qm on the deployment-repo path (config, skills, tools, and MCP servers) without maintaining a source fork. That works well for backend capabilities, except when an MCP tool returns something visual that users expect to see inline in the chat — a grid of media thumbnails, a chart, or a summary card with a link to open a record in our own web app.

Today we only have two options inside qm's web UI:

- Leave it as a raw tool row (hard to scan for media, charts, or multi-item previews).
- Have a skill ask the model to render a `miniapp` playground. That gets close, except the HTML is model-generated rather than deterministic, and `PLAYGROUND_CSP` blocks external image domains (`img-src data: blob:`) and outbound links (no `allow-popups` / host-mediated link open).

The alternative is forking `plugins/web-ui` to add custom card renderers in `chat.ts`, which is the one thing pulling us off the package deployment path.

What we'd like qm to support

- **MCP Apps (`_meta.ui.resourceUri` / `ui://` resources):** when an MCP tool declares a UI resource, core fetches/serves it through the same sandboxed iframe path `miniapp` already uses, and `plugins/web-ui` renders it inline on that message.
- **Standard MCP Apps `postMessage` bridge:** deliver the tool input and result (`tool-result`) into the iframe, and handle `ui/open-link` in the host so cards can link out to external HTTPS pages (like opening a record in an external app) without loosening the iframe sandbox.
- **Per-connector CSP allowlist:** let an admin or deployment config opt into `resourceDomains` (e.g., `img-src`) for a trusted MCP server so cards can show thumbnails without base64-inlining every image into a 512 KB HTML blob.

What this does not ask for

- No unsandboxed JS or custom React/Lit plugin hook running in the portal's own DOM.
- No changes on Slack — Slack keeps the tool's normal text/link output.
- No qm-specific card schema to maintain; using the MCP Apps spec means the same MCP server works in qm and other MCP clients.

Happy to narrow this down (even starting with read-only `tool-result` + `ui/open-link` before bidirectional `tools/call`) if that fits better.
