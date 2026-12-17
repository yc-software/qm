# Source forks and custom builds

Use a package deployment repository (initialized with `@yc-software/qm`) when you only need custom config, tools, skills, or services. Maintain a source fork when you want to change QM itself: core runtime, plugins, CLI, docs, or CI. Contributing changes upstream is optional.

## Create a source fork

For a private source fork, create a standalone private repository outside GitHub's fork network. Seed only `main` and set it explicitly as the default branch:

```bash
gh repo create <org>/qm-private --private
git clone --single-branch --branch main --no-tags git@github.com:yc-software/qm qm-private
git -C qm-private remote rename origin upstream
git -C qm-private remote add origin git@github.com:<org>/qm-private
git -C qm-private push -u origin main
gh repo edit <org>/qm-private --default-branch main
```

Do not seed with `git push --mirror`: it copies unrelated upstream branches and tags, leaves default-branch selection implicit, and can delete destination-only refs on later pushes. The `upstream` remote supplies source updates without copying those refs to your repository.

For a public source fork, GitHub's Fork button is also an option. A GitHub fork of a public repository cannot be private, so keep private work outside GitHub's fork network.

Review inherited workflows under `.github/workflows/` before enabling GitHub Actions or adding credentials. Choose the CI checks you want, and disable or adapt upstream release and publishing workflows for your own package and image registries. Copying the source does not configure production deployment CI.

## Customize and run your source

Keep deployment configuration, tools, skills, plugin images, and infrastructure in `deploy/layers/<org>/` in a private source fork, or in a separate private deployment repository when your source is public. Never commit secrets. See [`deploy/layers/README.md`](../deploy/layers/README.md) for initialization and layout. Keep deployment data separate from core code, and change core wherever your desired behavior requires it.

From the source checkout, install dependencies with `npm ci` and run the in-tree CLI (`node cli/bin/qm.ts`) after completing provider setup in [`deployment.md`](../deployment.md). Use the in-tree CLI when changing the CLI itself.

The checked-in `cli/manifest.json` holds placeholder image references rather than the published npm package's pinned release digests. For `--target docker` with `sandbox.backend: "local"`, build the local sandbox image first with `npm run sandbox:local:build` and set `"sandbox": { "backend": "local", "image": "qm-sandbox-local:latest" }` in `qm.config.jsonc`, because `--build-from .` builds service images rather than the sandbox base.

Run these commands from the source checkout root (passing `--config <dir>/qm.config.jsonc` on every command):

| Target   | Validate                                                  | Plan and deploy from source                                                                                                                              | Live verification                                                                                                                                                       | Notes                                                                                                              |
| -------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `docker` | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc` | `node cli/bin/qm.ts plan --config <dir>/qm.config.jsonc --build-from .` then `node cli/bin/qm.ts up --config <dir>/qm.config.jsonc --build-from .`       | `node cli/bin/qm.ts status --config <dir>/qm.config.jsonc` and `node cli/bin/qm.ts logs --config <dir>/qm.config.jsonc` (`check --live` is not implemented on `docker`) | Also supports `imageOverrides`; set `sandbox.image` for local sandboxes                                            |
| `fly`    | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc` | `node cli/bin/qm.ts plan --config <dir>/qm.config.jsonc --build-from .` then `node cli/bin/qm.ts up --config <dir>/qm.config.jsonc --build-from .`       | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc --live`                                                                                                        | Also supports `imageOverrides`                                                                                     |
| `aws`    | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc` | `node cli/bin/qm.ts plan --config <dir>/qm.config.jsonc --build-from .` then `node cli/bin/qm.ts up --config <dir>/qm.config.jsonc --build-from . --yes` | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc --live`                                                                                                        | `up` requires `--yes`; also supports `imageOverrides`                                                              |
| `render` | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc` | `node cli/bin/qm.ts plan --config <dir>/qm.config.jsonc` then `node cli/bin/qm.ts up --config <dir>/qm.config.jsonc`                                     | `node cli/bin/qm.ts check --config <dir>/qm.config.jsonc --live`                                                                                                        | Builds directly from the Git `repo` and `branch` in `qm.config.jsonc`; rejects `--build-from` and `imageOverrides` |

By default, `docker`, `fly`, and `aws` deployments select manifest images (or on `fly`, an explicit `imageFrom` / `--image-label` reference) rather than building local source changes. Follow the provider guide for sandbox image builds; service builds do not replace that step.

## Keep it current

For a source fork, the repository coding-agent skill `update-qm` (`.claude/skills/update-qm/`) merges upstream changes while preserving intentional local behavior. Land sync PRs with their merge ancestry intact, never squash or rebase them. Conflicts are expected maintenance work, not a requirement to discard customizations. Use the `upstream-pr` skill (`.claude/skills/upstream-pr/`) only when you want to contribute a generic change; it prepares a clean upstream branch without private deployment data or history.

For a package deployment, upgrade the exact `@yc-software/qm` dependency and lockfile, review contract changes and generated assets, then validate and deploy. There is no upstream source history to merge.
