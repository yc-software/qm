import type { Tenant } from "../tenants/context.ts";
import type { Keychain } from "../credentials/keychain.ts";
import { errMessage, reportFailure } from "../util/errors.ts";
import { isObj } from "../util/objects.ts";
import { gmailApi, gmailProfile, type GmailAccess } from "./gmail-api.ts";
import type { ownerAppConnections } from "./app-proxy.ts";

export interface GmailMailbox {
  email: string;
  accountId: string;
}

export function gmailAccounts(
  keychain: Pick<Keychain, "connectorAccessToken"> | undefined,
  apps: ReturnType<typeof ownerAppConnections>,
) {
  async function resolve(tenant: Tenant, owner: string, id: string, known?: GmailAccess) {
    const access =
      known ??
      (id === "personal" || id === "default"
        ? await keychain?.connectorAccessToken("gmail.googleapis.com", owner, id)
        : (await apps(tenant, owner, "gmail", id)).find((a) => a.accountId === id)?.request);
    return access ? gmailApi(access) : null;
  }

  return {
    async open(tenant: Tenant, owner: string, mailbox: GmailMailbox) {
      const request = await resolve(tenant, owner, mailbox.accountId);
      if (!request) throw new Error("Reconnect the Gmail account used by this watch.");
      const profile = await gmailProfile(request, mailbox.email);
      return { request, profile };
    },
    async list(tenant: Tenant, owner: string) {
      const errors: Array<{ accountId?: string; message: string; status?: number }> = [];
      function failed(error: unknown, accountId?: string) {
        reportFailure("Gmail connection lookup", error, accountId);
        errors.push({
          ...(accountId ? { accountId } : {}),
          ...(isObj(error) && typeof error.status === "number" ? { status: error.status } : {}),
          message: errMessage(error),
        });
      }
      async function probe(accountId: string, known?: GmailAccess) {
        try {
          const request = await resolve(tenant, owner, accountId, known);
          if (!request) return null;
          const { email } = await gmailProfile(request);
          return { accountId, email };
        } catch (error) {
          failed(error, accountId);
          return null;
        }
      }
      const connected = await apps(tenant, owner, "gmail").catch((error) => {
        failed(error);
        return [];
      });
      const results = await Promise.all([
        probe("personal"),
        probe("default"),
        ...connected.map((a) => probe(a.accountId, a.request)),
      ]);
      return { accounts: results.filter((a) => a !== null), errors };
    },
  };
}
