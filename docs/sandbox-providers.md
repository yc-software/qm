# Sandbox providers

QM ships its own sandbox providers. A deployment adds more as code: a module in its [deployment directory](./deploy-directory.md) that core loads at boot and runs beside the built-in ones. The provider shows up under its id in the `sandbox` tool's `list` and `create`, and `execute`, the file tools, background jobs and `retire` work on its computers as on any other ([sandbox resources](./sandbox-resources.md)).

## Where a provider lives

```text
sandbox-providers/
  <id>/index.ts
  <id>/<other files it imports>
```

`<id>` is the provider's name as the agent sees it: lowercase letters, digits or hyphens, not starting or ending with a hyphen, and not the name of a built-in sandbox backend. `sandbox-providers/` holds provider directories only, with no hidden files and no symlinks, because all of it ships in the core image. `qm check` validates this layout; it does not run the code.

## The contract

`index.ts` default-exports a `SandboxProvider`:

```ts
interface SandboxProvider {
  id: string;
  build(ctx: SandboxProviderContext): Sandbox | undefined;
}

interface SandboxProviderContext {
  env: NodeJS.ProcessEnv;
  defaultTimeoutSec: number;
  credentialPaths: CredentialPathSpec[];
  advertisedTools: readonly string[];
  installFiles(): readonly LayerInstallFile[];
  blobStaging: BlobStagingOptions;
  creatorOf(backingScopeId: string): Promise<string | undefined>;
  createdBy(backingScopeId: string): Promise<string | undefined>;
  creatorHeaders(backingScopeId: string): Promise<Record<string, string>>;
  createdByHeaders(backingScopeId: string): Promise<Record<string, string>>;
  onError(e: { category: string; code: string; message: string; scopeLabel?: string }, error?: unknown): void;
}
```

- `id` is the directory's name.
- `build` runs once, when core boots. It returns a `Sandbox`, the interface every built-in provider implements, whose `profile.backend` is the provider's id. It returns `undefined` when the provider's own settings are absent, and the provider is then not offered.
- A module that fails to load, exports something else, or throws from `build` stops core from booting, with the file named.

`ctx` carries what core hands its built-in providers:

| Field               | Meaning                                                                                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`               | Core's environment. A provider reads its own settings from it and returns `undefined` without them.                                                                                                                                                |
| `defaultTimeoutSec` | The deployment's default command timeout.                                                                                                                                                                                                          |
| `credentialPaths`   | The home paths that hold logins (`.aws`, `.netrc`, `.config/gh` and those the deployment's tools declare). Passed to `createExecSandboxBase`, they are what `execute` with `credentials` fills.                                                    |
| `advertisedTools`   | Names of the deployment's sandbox tools, for `profile.spec.tools`.                                                                                                                                                                                 |
| `installFiles`      | The deployment's sandbox tool files, for `createLayerToolInstaller`.                                                                                                                                                                               |
| `blobStaging`       | Options for `createBackendBlobStaging`, which moves large files between core and the computer.                                                                                                                                                     |
| `creatorOf`         | The person a computer that [acts as its creator](#computers-that-act-as-their-creator) acts as, from its sandbox record. `undefined` for any other computer, which several people may use.                                                         |
| `createdBy`         | The person who created a computer, from its sandbox record, for any computer. It is a record of who asked, for a provider's own logs and its service's audit trail; it is not attested and grants nothing.                                         |
| `creatorHeaders`    | The `x-qm-actor` and `x-qm-actor-aliases` headers that name that person to another service, as [memory providers](./memory-providers.md) receive them. It throws for any other computer, and for a person QM cannot attest.                        |
| `createdByHeaders`  | The same headers for the person who created any computer, from `createdBy`. They name who asked, for the provider's service to log; the computer does not act as that person. It throws for an unknown computer and for a person QM cannot attest. |
| `onError`           | Core's error log.                                                                                                                                                                                                                                  |

## What a provider imports

A provider imports Node built-ins, its own files, and one module of core, `qm/sandbox-provider`:

- every type of the `Sandbox` interface (`Sandbox`, `SandboxHandle`, `AgentComputerProfile`, `ExecResult`, …), `SandboxProvider` and `SandboxProviderContext`;
- `createExecSandboxBase`, which turns one function that runs a script on a named machine into provisioning, `run`, and file reads and writes, with `sandboxScopeName` for the machine names it uses;
- `createExecByteFiles` (files over that function in base64 chunks), `createExecFileOps`, `createExecExport`, `createExecProcessSessions` (background jobs) and `createBackendBlobStaging`;
- `execDetached` and `awaitDetached`, which start a command detached on the machine and poll for its exit with short calls, for a provider whose transport caps how long one call may last;
- `createLayerToolInstaller`, `ephemeralCredLinkPaths`, `CapabilityUnsupportedError`, `execFailureDetail`, `fetchWithRetry`, `sleep`, `errMessage`, `withRequestId` and `shq`.

Core's built-in providers are written with the same functions, and the import resolves to the very modules core is running. In the core image the providers sit inside core's own package, where `qm/sandbox-provider` is the package naming itself. In a repository that keeps a QM checkout beside its deployment directory, link the checkout once as `node_modules/qm` (for example `ln -s ../qm node_modules/qm`) so the editor, the type checker and the provider's own tests resolve the same module.

Nothing is installed for a provider in v1: `sandbox-providers/` holds no `package.json` and no `node_modules`, and a provider cannot import an npm package of its own.

## A complete provider

This provider runs every computer's commands with `sh` on the machine core runs on. Core's own tests load it from `test/fixtures/sandbox-providers/shell/`.

```ts
import { execFile } from "node:child_process";
import {
  CapabilityUnsupportedError,
  createExecByteFiles,
  createExecFileOps,
  createExecProcessSessions,
  createExecSandboxBase,
  execFailureDetail,
  shq,
  type ExecResult,
  type Sandbox,
  type SandboxProvider,
} from "qm/sandbox-provider";

const provider: SandboxProvider = {
  id: "shell",
  build(ctx): Sandbox | undefined {
    const homeDir = ctx.env.SHELL_PROVIDER_HOME;
    if (!homeDir) return undefined;
    const actsAsCreator = ctx.env.SHELL_PROVIDER_ACTS_AS_CREATOR === "1";
    const exec = (_name: string, script: string, timeoutSec: number): Promise<ExecResult> =>
      new Promise((resolve) =>
        execFile(
          "sh",
          ["-c", script],
          { cwd: homeDir, env: { PATH: ctx.env.PATH, HOME: homeDir }, timeout: timeoutSec * 1000, maxBuffer: Infinity },
          (error, stdout, stderr) => {
            const exit = typeof error?.code === "number" ? error.code : undefined;
            resolve({
              stdout,
              stderr: error && exit === undefined ? stderr + error.message : stderr,
              code: error ? (exit ?? 124) : 0,
              timedOut: error?.killed === true,
            });
          },
        ),
      );
    const { writeAbsBytes, readAbsBytes } = createExecByteFiles("shell", exec);
    const base = createExecSandboxBase({
      label: "shell",
      prefix: "qm",
      homeDir,
      defaultTimeoutSec: ctx.defaultTimeoutSec,
      ...(actsAsCreator ? {} : { credentialPaths: ctx.credentialPaths }),
      deleteFailureCode: "shell_delete_failed",
      onError: ctx.onError,
      exec,
      writeAbsBytes,
      readAbsBytes,
      ensureResident: () => Promise.resolve({ coldStart: false }),
      isProvisioned: () => false,
      recreateScratch: () => Promise.reject(new CapabilityUnsupportedError("shell", "scratch computers")),
      deleteInstance: () => Promise.resolve(),
    });
    const processes = createExecProcessSessions({
      run: (handle, command, opts) =>
        exec(handle.id, command, opts?.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : ctx.defaultTimeoutSec),
    });
    return {
      profile: {
        backend: "shell",
        writablePersistence: "provider_managed",
        processSessions: true,
        egressEnforcement: "none",
        ...(actsAsCreator ? { actsAsCreator } : {}),
        spec: { os: "The machine core runs on, through sh.", homeDir, workdir: base.workspaceDir },
      },
      ...processes,
      ...createExecFileOps({ label: "shell", exec, writeInline: writeAbsBytes }),
      provision: base.provision,
      run: base.run,
      writeFileBytes: base.writeFileBytes,
      writeFile: base.writeFile,
      readFileBytes: base.readFileBytes,
      readFile: base.readFile,
      teardown: base.teardown,
      destroyScope: async (scope) => {
        const removed = await exec(scope, `rm -rf ${shq(base.workspaceDir)}`, ctx.defaultTimeoutSec);
        if (removed.code !== 0)
          throw new Error(`shell delete ${scope}: ${execFailureDetail(removed, ctx.defaultTimeoutSec)}`);
      },
    };
  },
};

export default provider;
```

A real provider replaces `exec` with a call to its own machines, starts or finds the machine in `ensureResident`, and deletes it in `deleteInstance` and `destroyScope`. This one leaves the deployment's sandbox tools out; a provider that wants them on its machines passes `installLayerTools: createLayerToolInstaller(ctx.installFiles)` to `createExecSandboxBase` and lists `ctx.advertisedTools` in `profile.spec.tools`. `sandbox` offers `retire` when the provider implements `destroyScope`, and `status` and `restart` when it implements `computerStatus` and `restartComputer`.

## What core does with a deployment's provider

- It is used only through sandbox resources: the agent creates a computer with `sandbox create` and the provider's id. A deployment's provider can never be `SANDBOX_BACKEND`, so core reaches one only through a computer somebody made on it.
- Scratch computers follow a scope's default computer, as with any backend. A provider that cannot make one rejects in `recreateScratch` with `CapabilityUnsupportedError`, as the example does, and a scratch command in a scope whose default computer is that provider's then fails with that error.
- Core cannot tell whether a deployment's provider keeps tenants apart, so only a single-tenant deployment can use one.
- A deployment's provider boots its own image: `SANDBOX_IMAGES` refuses its id.
- What `createExecSandboxBase` does on a machine: it makes `<homeDir>/workspace`, and, when given `credentialPaths`, at each provision it replaces those home paths with links into `/tmp/agent-creds`, moving anything already there to `<homeDir>/.agent-displaced`. Outside the workspace core otherwise only adds files of its own: `$HOME/.agent-proc` for background jobs, `$HOME/.auto-pilot` for the review gate's git hooks when the turn has one, `<homeDir>/.qm-exec-*` while a detached command runs, and temporary files under `/tmp`. Skills and subagent directories live in the workspace.

## Computers that act as their creator

A provider sets `profile.actsAsCreator` when a machine holds the identity and logins of the person it was made for, so whoever runs a command on it acts as that person. Core stores the flag on each sandbox record when the computer is created, and then enforces:

- Only the creator can create it, and only in their own personal scope: never as a background job's computer or a swarm's worker or forum.
- Only the creator can use it, and only from their own private conversation with QM: a turn in their personal scope whose replies go to them alone, the rule under which core names a person to a [memory provider](./memory-providers.md).
- Someone else who may manage the creator's personal scope, such as an org admin removing a departed person's computers, can see it and retire it, and do nothing else with it.
- It is never a scope's default computer, so every command names it with `sandbox_id`.
- `execute` on it refuses `credentials`.

Such a provider leaves `credentialPaths` out of `createExecSandboxBase`, so core does not touch the home's login paths: they are the person's own. It finds the person with `ctx.creatorOf` and names them to its own machines' service with `ctx.creatorHeaders`, so that service can check the machine belongs to them.

The flag belongs to a computer from the moment it is created and does not change afterwards. A provider that starts setting it later leaves its earlier computers as they were, shared and with no creator for `ctx.creatorOf` to return, so set it before the provider's first computer is made.

## Computers for members only

A provider sets `profile.internalOnly` when its machines must take commands only from the organization's own members, for example machines that reach internal systems on a service identity. Core stores the flag on each sandbox record when the computer is created, and then:

- Refuses it to a turn whose sender is not a member acting as themselves, whether the turn names it to run a command, read or write a file, or attach its files to a message. A turn from a member in the same conversation can still use it.
- Never makes it a scope's default computer, a background job's computer, or a swarm's board or worker, so every command names it with `sandbox_id`. A deployment's provider can never be `SANDBOX_BACKEND`, so it is never the default backend either.

A member acting as themselves is a turn whose sender the identity service classifies `internal` and that is not bot work: people in the organization's directory and external members an admin invited, while their invitation lasts, including in turns their API tokens, crons and subagents run for them. The same rule decides a turn's `actAsActor`. Everyone else is refused: guests and other workspaces' members in a channel shared with another organization, deactivated or offboarded people, people whose invitation expired or was revoked, and bot work such as another bot's Slack message.

As with `actsAsCreator`, the flag belongs to a computer from the moment it is created.

## How a provider reaches core

Core loads the providers it finds in `sandbox-providers/` beside its own source, which is `/app/sandbox-providers/` in the core image. There is no setting: the directory is the switch, and each provider decides from its own environment whether it is offered. Give a provider its settings with `env.core` and its secrets with `secretEnv.core` in `qm.config.jsonc`.

`qm up --build-from` on the `docker` and `aws` targets hands the deployment's `sandbox-providers/` to the core image build as the `sandbox-providers` build context, which fills the stage of that name in `deploy/core/Dockerfile`. This needs BuildKit with named build contexts, the default builder since Docker 23; a Dockerfile of your own named in `aws.services.core.dockerfile` must keep that stage and its `COPY`. Every other way of running core leaves the directory out, and `qm up` refuses rather than deploy without it:

- The released core image does not carry a deployment's providers, so a deployment with `sandbox-providers/` builds core from source.
- The `fly` and `render` targets cannot hand the directory to their builds.
- An AWS `--candidate` deploys the images it was built with, so build the candidate with `--build-from`.

Provider code runs in core with core's privileges: it sees core's whole environment and can reach anything core can. It never travels through the deployment-layer API or the database.
