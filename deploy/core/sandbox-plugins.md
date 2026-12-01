# Deployment sandbox plugins

No deployment sandbox plugins were built into this image.

A deployment adds them by keeping a `sandbox-plugins/` directory next to its `qm.config.jsonc`.
`qm up --build-from` passes that directory to this Dockerfile as the `sandbox-plugins` build
context, which lands at `/deployment/layer/sandbox-plugins/` with `/deployment/qm` linked to
`/app`. Code written against the deployment repo layout (`layer/` beside the `qm/` checkout, so
`../../../qm/src/...` from `layer/sandbox-plugins/<name>/`) therefore runs unchanged. Enable a
plugin with `SANDBOX_PLUGINS=/deployment/layer/sandbox-plugins/<name>/index.ts`.

Plugins may import Node built-ins and core modules only; the image installs no packages for them.
