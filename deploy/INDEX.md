# deploy: service images, Helm chart, sandbox images, app runners, example stacks

Covers: `deploy/`

Build and packaging inputs for running QM. No file under `src/`, `cli/src/` or `plugins/` imports from this directory; other code names these files by path and uses what they build. Six groups: the images of the two long-running services, core (the server, `node src/index.ts`) and the egress proxy (the forward proxy sandboxes send outbound traffic through); a Helm chart that deploys those two; sandbox base images for E2B and DigitalOcean Managed Agents; a runner image for published apps (apps an agent deploys) on Porter, plus a MinIO image for the CLI's Render target; the builder of the connector SDK bundle (the Composio SDK as one file, which core copies into Sprites and Modal sandboxes); and example stacks (a stack is one deployment's config directory: `qm.config.jsonc` plus secrets). Example: a sandbox sends `CONNECT api.example.com:443` to the proxy on port 48080. Envoy's Lua filter (`deploy/egress-proxy/envoy.yaml#envoy_on_request`) asks the decision service on `127.0.0.1:48081` (`src/egress-authz-main.ts#buildEgressAuthzServer`), which answers 200 with an `x-egress-upstream-address` header; Envoy dials exactly that address.

## Entry points

- `deploy/core/Dockerfile`: the core image. Build context is the repo root; `CMD ["node", "src/index.ts"]`. Built by `.github/workflows/release-package.yml#deploy/core/Dockerfile` (main only; pushed to ghcr and cosign-signed), `scripts/smoke-core-image.sh#docker build` (CI's core-image check), and the CLI when it builds from source: `cli/src/backends/docker.ts#resolveImage`, `cli/src/backends/fly.ts#serviceWorkload`, `cli/src/backends/aws.ts#publishWorkloadImage`, `cli/src/render-services.ts#renderWorkloads`. `porter/apps/core.yaml#deploy/core/Dockerfile` names it as a Porter app's build file.
- `deploy/egress-proxy/start.sh`: the egress-proxy image's `CMD`. Adds the metadata firewall rules, starts `src/egress-authz-main.ts` and Envoy, exits 1 when either dies and 0 on TERM or INT. The image has the same builders as core except the smoke script (`porter/apps/egress-proxy.yaml#deploy/egress-proxy/Dockerfile`).
- `deploy/connector-sdk/build.mjs [outDir]`: run by `package.json#build:connector-sdk` (the pre-hook of `npm start`, `dev`, `worker` and `test`; it runs `npm ci` in this directory first), by the `connector-sdk-build` stage of the core image, and inside the Modal image (`scripts/modal-build-image.ts#node build.mjs /opt/qm/composio`).
- `deploy/e2b/e2b.Dockerfile`: read as text by `scripts/e2b-build-template.ts#e2b.Dockerfile` (`package.json#build:e2b-template`), which builds the E2B template named by `E2B_TEMPLATE_NAME` (default `qm-base`) and prints the value for `E2B_TEMPLATE_ID`.
- `deploy/do-managed-agents/register-template.sh [tag]`: run by hand; no script, workflow or package script calls it. Builds and pushes the image, creates or updates a Managed Agents template, waits for its build.
- Helm chart `deploy/helm/Chart.yaml`: installed by hand with `helm`; no script, workflow or package script packages or installs it (searched `src plugins cli scripts desktop ios test .github package.json` for `deploy/helm`), and only `test/helm-chart.test.ts#helm` renders it.
- `deploy/porter-runner/Dockerfile`: built and pushed by `package.json#deploy:porter-runner-image`.
- `deploy/render-minio/Dockerfile`: the `minio` workload of the CLI's Render target (`cli/src/render-minio.ts#renderMinioWorkload`).

## Can and can't

Core image

- Can: carry deployment-supplied sandbox providers. The `sandbox-providers` stage is empty and is copied to `/app/sandbox-providers/`; a build fills it with `--build-context sandbox-providers=DIR` (`deploy/core/Dockerfile#FROM scratch AS sandbox-providers`). The CLI passes that flag for core on its docker and aws targets only (`cli/src/sandbox-providers.ts#sandboxProviderBuildContext`); which CLI runs may carry providers is in cli/src/INDEX.md (`cli/src/sandbox-providers.ts#sandboxProvidersLeftOut`). Core loads the directory in `src/sandbox/sandbox-providers.ts#loadSandboxProviders`.
- Can't: use a `cli/src` file from `src/` unless it is on the image's `COPY cli/src/` line. The image copies named files, not the directory (`deploy/core/Dockerfile#COPY cli/src/canonical-json.ts`); `test/core-cli-import-closure.test.ts#copiedCliSources` fails when `src/` imports one that is not copied, or a copied file imports one that is not. The egress-proxy image has the same rule for what `src/egress-authz-main.ts` reaches.
- The image holds only what the Dockerfile copies (`deploy/core/Dockerfile#COPY plugins/onboarding`). A new plugin or top-level directory that core reads at runtime needs its own `COPY` line.
- The build fails when `npm run audit:prod` fails (`deploy/core/Dockerfile#audit:prod`) or when ImageMagick cannot downscale png, jpeg, webp or gif (`deploy/core/Dockerfile#magick cannot downscale`).
- Runs as user `node` with `NODE_ENV=production` and `DATA_DIR=/data`; exposes 8080 and 8000 (`deploy/core/Dockerfile#EXPOSE 8080 8000`). Core's TypeScript is not compiled; only the web UI is built. Build args: `WEB_UI_BASE` (default `/`) and `GIT_SHA`.
- Binaries besides Node: `git`, `git-daemon`, `docker-cli`, `curl`, ImageMagick, util-linux and `wireproxy` (`deploy/core/Dockerfile#apk add --no-cache ca-certificates`).

Egress proxy

- Can: proxy HTTP CONNECT and absolute-form plain HTTP on port 48080 (`deploy/egress-proxy/envoy.yaml#allow_absolute_url`).
- Fails closed. Lua lets a request through only when the decision service answers 200 with `x-egress-upstream-address`. A 407 is passed on as a proxy challenge; any other status, a missing header, or a failed or timed-out check (10 s) becomes 403 (`deploy/egress-proxy/envoy.yaml#envoy_on_request`).
- Token and policy rules are not in this directory; `src/egress-authz-main.ts#checkStatus` decides.
- Can't: forward to cloud metadata hosts. The `blocked_metadata` virtual host has only 403 routes (`deploy/egress-proxy/envoy.yaml#blocked_metadata`), and `deploy/egress-proxy/start.sh#firewall iptables` adds REJECT rules for `169.254.0.0/16` and `fd00:ec2::254`. The firewall step only warns when it fails; the container still starts (`deploy/egress-proxy/start.sh#NET_ADMIN missing?`).
- Can't: let the client pick the upstream address. Lua removes a client-sent `x-egress-upstream-address`, and the `original_dst` cluster dials the address the decision service returned (`deploy/egress-proxy/envoy.yaml#original_dst_lb_config`). `proxy-authorization` is removed before forwarding (`deploy/egress-proxy/envoy.yaml#request_headers_to_remove`).
- Envoy's admin interface is a unix socket with mode 0600, not a TCP port (`deploy/egress-proxy/envoy.yaml#/tmp/envoy-admin.sock`).
- An invalid Envoy config, or a decision service that fails to import, fails the image build (`deploy/egress-proxy/Dockerfile#envoy --mode validate`, `deploy/egress-proxy/Dockerfile#egress-authz-main.ts`).

Helm chart

- Deploys core and egress-proxy only; any other key under `services` fails the render (`deploy/helm/templates/deployment.yaml#unknown service`). It has no Postgres or object storage; `DATABASE_URL` is an input (`deploy/helm/values.yaml#DATABASE_URL`).
- Requires `publicUrl` (`deploy/helm/templates/deployment.yaml#Set publicUrl`) and, per service, `imageRef`, `tag` or the chart-wide `image.tag` (`deploy/helm/templates/_helpers.tpl#qm.image`).
- Can't: run more than one core replica when `services.core.persistence.enabled` is true (`deploy/helm/templates/deployment.yaml#core persistence supports at most one replica`). Persistence also sets strategy `Recreate`, `fsGroup: 1000` and `DATA_DIR=/data`, and rejects any other `DATA_DIR` (`deploy/helm/templates/deployment.yaml#core persistence requires DATA_DIR=/data`). Without persistence the chart sets no replica limit.
- Can't: move the egress proxy off port 48080 (`deploy/helm/templates/deployment.yaml#services.egress-proxy.port must be 48080`). Core's `port` and `publicPort` must differ, and a `PORT` or `PUBLIC_PORT` given in `env` must equal them (`deploy/helm/templates/deployment.yaml#conflicts with services.core`).
- `auth.enabled` (default true) wires core to its embedded sign-in broker on `http://127.0.0.1:8099` (`deploy/helm/templates/deployment.yaml#AUTH_EMBEDDED`) (rules in `plugins/portal/INDEX.md`). With `auth.enabled: false` the Deployment template wires no `AUTH_*` or `OIDC_*` key.
- Env precedence, lowest first: chart-wired values, `env`, `services.NAME.env` (`deploy/helm/templates/deployment.yaml#mergeOverwrite`). Set after that merge, so they win on core: `PORT`, `PUBLIC_PORT`, the `VAULT_*` keys when `vault.addr` is set, and `DATA_DIR` with persistence.
- Chart-wired values are `AGENT_API_URL` and `PUBLIC_WEB_URL` (from `publicUrl`) and the sign-in keys on core, and `CORE_API_URL` on the proxy (`deploy/helm/templates/deployment.yaml#CORE_API_URL`). The chart sets nothing that tells core where the egress proxy is.
- Vault: `vault.addr` sets `VAULT_ADDR` and the optional `VAULT_*` keys on core; `vault.auth.tokenAudience` also mounts a projected service-account token (600 s) and sets `VAULT_AUTH_JWT_FILE` (`deploy/helm/templates/deployment.yaml#VAULT_AUTH_JWT_FILE`).
- Core's termination grace period is 30 s plus `SHUTDOWN_DRAIN_MS` (read from `env` and `services.core.env` only, default 30000) rounded up to seconds (`deploy/helm/templates/deployment.yaml#terminationGracePeriodSeconds`).
- Ingress is off by default and routes every host to core's `publicPort` (`deploy/helm/templates/ingress.yaml#ingress routes to core's public front door`). Both Services are `ClusterIP` unless `services.NAME.serviceType` is set (`deploy/helm/templates/service.yaml#serviceType`).

Sandbox images

- The E2B template has Postgres 16 with pgvector (trust auth, `fsync = off`), Claude Code, Codex, `gh`, the AWS CLI, a Python venv on `PATH`, `x-api`, Playwright Chromium, and a user `user` with passwordless sudo that keeps the proxy variables (`deploy/e2b/e2b.Dockerfile#NOPASSWD`). Its build context must be the repo root because it copies `fly/tools/x-api` (`scripts/e2b-build-template.ts#fileContextPath: repoRoot`). The Dockerfile has no `CMD`; Postgres is started by the template start command in `scripts/e2b-build-template.ts#setStartCmd`.
- The DigitalOcean image has Node, Python, git and shell tools, and no agent CLIs or Postgres; `HOME` is `/workspace/home` (`deploy/do-managed-agents/Dockerfile#HOME=/workspace/home`). Core takes the template name from `src/sandbox/sandbox-settings.ts#DO_AGENTS_TEMPLATE`.

## State

- Connector SDK bundle: `sdk.cjs`, `sha256` and `LICENSES.txt`, written to `.generated/connector-sdk` at the repo root (git-ignored) or to the directory given as the first argument (`deploy/connector-sdk/build.mjs#process.argv[2]`). `src/sandbox/connector-sdk.ts#loadConnectorSdk` reads it and throws when it is missing or its checksum differs; core puts that loader in the options shared by every sandbox builder (`src/wiring.ts#connectorSdk: loadConnectorSdk`), only the Sprites and Modal sandboxes read it (`src/sandbox/sprites-sandbox.ts#opts.connectorSdk`, `src/sandbox/modal-sandbox.ts#opts.connectorSdk`), and `src/sandbox/connector-sdk.ts#installConnectorSdk` writes the bundle into the sandbox unless the image already has the same bundle at `/opt/qm/composio`.
- Helm objects: Secret FULLNAME-env from non-empty `secretEnv` values (`deploy/helm/templates/secret.yaml#stringData`), attached by `envFrom` to both Deployments together with any `envFrom` entries; PVC FULLNAME-core-data, `ReadWriteOnce`, kept on uninstall (`deploy/helm/templates/pvc.yaml#helm.sh/resource-policy: keep`), unless `existingClaim` is set; an optional ServiceAccount. Each pod template carries a checksum of the rendered Secret (`deploy/helm/templates/deployment.yaml#checksum/secret-env`).
- Egress proxy: decision service on `AUTHZ_PORT` (default 48081, `src/egress-authz-main.ts#AUTHZ_PORT`). The decision service also reads `CAPABILITY_SECRET`, `CORE_API_URL` and `CORE_SIGNING_SECRET` (`src/egress-authz-main.ts#CAPABILITY_SECRET`). The two secrets reach it through the shared Secret, `envFrom`, `env` or `services.egress-proxy.env`.
- Env read by `register-template.sh`: `DO_REGISTRY`, `TEMPLATE_NAME` (`deploy/do-managed-agents/register-template.sh#TEMPLATE_NAME`).

## Already here, don't rebuild

- Service image convention: a service named X builds from deploy/X/Dockerfile, and `cli/src/util.ts#resolveBuildRepoRoot` rejects a checkout that lacks it. Among the CLI targets only aws can point elsewhere, with `aws.services.NAME.dockerfile` (`cli/src/backends/aws.ts#spec.dockerfile`). The service names are `cli/src/services.ts#SERVICE_NAMES`.
- Signed images per main commit: the release workflow pushes `core` and `egress-proxy` tagged with the commit SHA to the registry that is the chart's default `image.repository` (`deploy/helm/values.yaml#repository:`), so `image.tag=SHA` selects them.
- Sign-in broker wiring exists twice: the chart sets the same keys and values (`deploy/helm/templates/deployment.yaml#AUTH_BROKER_UPSTREAM`) as the CLI's `cli/src/services.ts#brokerWiring`.
- `AUTH_*` to `OIDC_*` mirroring in the chart: `AUTH_ALLOWED_EMAILS` and `AUTH_ALLOWED_EMAIL_DOMAIN` from `env`, only when `auth.enabled` is true, `envFrom` is empty and the `OIDC_*` key is not already set (`deploy/helm/templates/deployment.yaml#OIDC_ALLOWED_EMAILS`); those two plus `AUTH_CLIENT_SECRET` from `secretEnv`, whatever `auth.enabled` is (`deploy/helm/templates/secret.yaml#OIDC_CLIENT_SECRET`).
- Two Porter images: `deploy/porter-runner/Dockerfile` is the published-app runner (`PORTER_DEPLOY_RUNNER_IMAGE`); the Porter sandbox image is built from the `porter` directory (`package.json#sandbox:porter:build`). Core falls back to `PORTER_SANDBOX_IMAGE` when the runner image is unset (`src/deploy/deploy-settings.ts#PORTER_DEPLOY_RUNNER_IMAGE`).
- The Render published-app runner is not in this directory: its files are under `src/deploy/render-runner/` and `src/deploy/render-runner-image.ts#createRenderRunnerBuilder` turns them into a Render sandbox snapshot; see `src/deploy/INDEX.md`.

## Files

| File                                            | What it is                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy/connector-sdk/build.mjs`                | Bundles `@composio/core` into one CommonJS file with esbuild, checks it exports `Composio`, writes the bundle, its sha256 and collected licenses. |
| `deploy/connector-sdk/package.json`             | Pins `@composio/core` 0.18.1 and esbuild for the bundle build.                                                                                    |
| `deploy/connector-sdk/package-lock.json`        | Lockfile; `build.mjs` walks its `packages` to collect license files of non-dev dependencies.                                                      |
| `deploy/core/Dockerfile`                        | Core image: wireproxy, connector SDK and web UI build stages, then Alpine Node with `src`, `db`, seeds, selected `cli/src` files and plugins.     |
| `deploy/do-managed-agents/Dockerfile`           | Sandbox image for DigitalOcean Managed Agents: Debian Node with git, Python and shell tools; entrypoint `sleep infinity`.                         |
| `deploy/do-managed-agents/register-template.sh` | Builds and pushes that image to a DigitalOcean registry and creates or updates the template; polls the build up to 60 times, 20 s apart.          |
| `deploy/e2b/e2b.Dockerfile`                     | E2B sandbox template; contents under Can and can't, Sandbox images.                                                                               |
| `deploy/egress-proxy/Dockerfile`                | Egress-proxy image: Envoy binary plus Node with `src`; validates `envoy.yaml` and import-checks the decision service at build time.               |
| `deploy/egress-proxy/envoy.yaml`                | Envoy config; behaviour under Can and can't, Egress proxy.                                                                                        |
| `deploy/egress-proxy/start.sh`                  | Container entry: metadata firewall rules, starts the decision service and Envoy, stops both and exits 1 when either exits.                        |
| `deploy/helm/Chart.yaml`                        | Chart metadata: name `qm`, version 0.4.0.                                                                                                         |
| `deploy/helm/templates/_helpers.tpl`            | Named templates: names, labels (rejects overriding chart-owned labels), `qm.hasSecretEnv`, service account name, `qm.image`.                      |
| `deploy/helm/templates/deployment.yaml`         | One Deployment per enabled service; validates values, wires env (URLs, embedded sign-in, ports, Vault, data dir), probes, volumes.                |
| `deploy/helm/templates/ingress.yaml`            | Optional Ingress to core's public port, with optional TLS and cert-manager issuer annotation.                                                     |
| `deploy/helm/templates/pvc.yaml`                | Core data PVC when persistence is on and no existing claim is named.                                                                              |
| `deploy/helm/templates/secret.yaml`             | The env Secret; see State and the `AUTH_*` to `OIDC_*` mirroring bullet.                                                                          |
| `deploy/helm/templates/service.yaml`            | One Service per enabled service; core also exposes its public port.                                                                               |
| `deploy/helm/templates/serviceaccount.yaml`     | ServiceAccount when `serviceAccount.create` is true.                                                                                              |
| `deploy/helm/values.yaml`                       | Chart defaults: image repository, `secretEnv` key list, ingress, core and egress-proxy ports, probes, resources.                                  |
| `deploy/porter-runner/Dockerfile`               | Runner image for apps published through Porter: Alpine Node with bash, curl, git, python3; `sleep infinity`.                                      |
| `deploy/render-minio/Dockerfile`                | One line: a digest-pinned MinIO image for the CLI Render target's storage service.                                                                |
| `deploy/stacks/acme/.env.example`               | Secret names for the acme example stack, values empty.                                                                                            |
| `deploy/stacks/acme/qm.config.jsonc`            | Example stack: Fly target, services core, slack, egress-proxy, Google OIDC endpoints, S3 stores.                                                  |
| `deploy/stacks/acme/test/conformance.test.ts`   | Test: the acme config loads under contract version 1 and its sandbox layer validates.                                                             |
| `deploy/stacks/broker/qm.config.jsonc`          | Example stack: Fly target, services core, slack, auth (built-in sign-in broker with email by Resend).                                             |
| `deploy/stacks/demo.json`                       | Example stack in plain JSON: core only, `imageFrom`, VM size.                                                                                     |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests). One file: `node scripts/run-pg-tests.mjs test/helm-chart.test.ts`.
- `test/helm-chart.test.ts`: renders the chart with `helm template` (`HELM_BIN` overrides the binary). Skipped when Helm is absent, except that with `CI` set the file fails at import. Pins the service list, the `publicUrl` and image requirements, persistence rules, ports, grace period, sign-in and allowlist wiring, Vault.
- `test/render-minio-scripts.test.ts`: builds the render-minio image with Docker (skipped without a daemon), starts it with `renderMinioCommand` and runs the init command twice. It requires `sh`, `mc`, `timeout`, `mktemp` and `base64` in the MinIO image (`test/render-minio-scripts.test.ts#command -v sh mc timeout mktemp base64`).
- Tests that assert on source text here: `test/deploy-core-image.test.ts` (the exact `COPY scripts/audit-prod.ts` and `RUN npm ci --omit=dev --ignore-scripts && npm run audit:prod` lines, `git` in `apk add`, the Slack manifest copy, and that every `COPY` source exists); `test/secret-schema-drift.test.ts` (the line `ENV NODE_ENV=production`); `test/core-cli-import-closure.test.ts` (it reads only lines that start with `COPY cli/src/` and end with ` ./cli/src/`); `test/egress-proxy-config.test.ts` (`envoy.yaml` contains `x-egress-upstream-address` and `type: ORIGINAL_DST` and not `dynamic_forward_proxy`).
- Stacks: `cli/test/stack-configs.test.ts#stackConfigPaths` loads every `.json` directly under `deploy/stacks` and every `qm.config.jsonc` one level down and runs the static check. `cli/test/fly-derive.test.ts`, `cli/test/fly-logs.test.ts`, `cli/test/fly-sandbox.test.ts`, `cli/test/fly-timing.test.ts` and `cli/test/auth-broker.test.ts` use the acme config (the last also the broker config) as fixtures, so editing them changes those results.
- `deploy/stacks/acme/test/conformance.test.ts` runs only in CI's CLI job, after the CLI package is built (`.github/workflows/cicd.yml#Deployment stack contracts`); it imports the CLI package's `./contract` export, which resolves to `cli/dist` (`cli/package.json#./contract`). Its sandbox-layer assertion checks nothing: the stack has no `sandbox` directory, and `cli/src/sandbox-layer.ts#validateSandboxLayer` returns no errors for a missing one.
- No test or pull-request check builds the egress-proxy, E2B, DigitalOcean or porter-runner image, and none names `deploy/egress-proxy/start.sh` or `register-template.sh`. CI builds the egress-proxy image, with its `envoy --mode validate` gate, only in the release workflow on main. The pull-request core-image build is selected by `scripts/select-ci.ts#IMAGE_CHECKS` plus the Dockerfile's `COPY` sources, or by a change that runs every suite.

## Traps

- With the default `secretEnv` the chart always renders the Secret and gives both Deployments `envFrom` it: two keys ship non-empty (`deploy/helm/values.yaml#PORTER_SANDBOX_IMAGE`), which makes `deploy/helm/templates/_helpers.tpl#qm.hasSecretEnv` true. The egress proxy therefore receives every `secretEnv` value.
- `services.NAME.type` (`web`, `worker`) in `deploy/helm/values.yaml#type: worker` is read by no template. The Service port is named `http` for the egress proxy too, while its container port is named `proxy`.
- `AUTHZ_PORT` moves only the decision service; `deploy/egress-proxy/envoy.yaml#port_value: 48081` stays, and the listener port is fixed the same way (`deploy/egress-proxy/envoy.yaml#port_value: 48080`). The CLI's container health check hard-codes 48081 and the admin socket path (`cli/src/services.ts#/tmp/envoy-admin.sock`).
- The core image's web UI stage copies one file from `docs` (`deploy/core/Dockerfile#docs/images/slack-app-config-token-setup.gif`), which `plugins/web-ui/src/slack-setup.ts#slack-app-config-token-setup.gif` imports. Removing the file fails the image build and `test/deploy-core-image.test.ts`.
- The DigitalOcean image builds from its own directory (`deploy/do-managed-agents/register-template.sh#docker build`). Core, egress-proxy, porter-runner and the E2B template build from the repo root.
- The Modal image build copies exactly three files from `deploy/connector-sdk` by name: `package.json`, `package-lock.json`, `build.mjs` (`scripts/modal-build-image.ts#build.mjs`). A fourth file the build needs would be missing there.
- Nothing loads the example stacks at runtime: outside tests, `deploy/stacks` is named only by `scripts/select-ci.ts` and as a path string in `cli/src/backends/fly.ts#derivedTomlFor`, which only `cli/test` calls.
- `deploy/stacks/acme/.env.example` is not what `cli/src/secrets.ts#renderEnvExample` emits for the acme config (it names consumers `admin`, `portal` and `web-ui`, which are not services), and no test compares them.
