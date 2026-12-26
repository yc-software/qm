import type { ProvisionOptions, Sandbox, SandboxHandle } from "../../src/sandbox/sandbox.ts";

export function tapProvision(
  sandbox: Sandbox,
  tap: (opts: ProvisionOptions | undefined, handle: SandboxHandle) => unknown,
): void {
  const provision = sandbox.provision.bind(sandbox);
  sandbox.provision = async (owner, opts) => {
    const handle = await provision(owner, opts);
    await tap(opts, handle);
    return handle;
  };
}
