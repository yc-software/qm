import type { TeamsChannelAccount } from "@microsoft/teams.api";
import { adminStatusFromGrants, type AdminService } from "../../admin/admin-service.ts";
import { personKey } from "../../directory/person.ts";
import type { Tenant } from "../../tenants/context.ts";
import type { GenericChatUser } from "../generic-chat/protocol.ts";
import { encodeTeamsUser, type TeamsBot } from "./ids.ts";

export interface TeamsIdentity {
  workspaceMembers: (emails: readonly string[]) => Promise<Set<string>>;
  admin: Pick<AdminService, "listGrants">;
}

export async function teamsParticipants(
  deps: TeamsIdentity,
  tenant: Tenant,
  accounts: TeamsChannelAccount[],
  bot: TeamsBot,
): Promise<GenericChatUser[]> {
  const emails = accounts.map((m) =>
    m.tenantId === bot.tenantId && m.userRole === "user"
      ? (m.email ?? m.userPrincipalName)?.trim().toLowerCase()
      : undefined,
  );
  const candidates = new Set(emails.filter((email): email is string => !!email?.includes("@")));
  const [allowed, grants] = await Promise.all([
    candidates.size ? deps.workspaceMembers([...candidates]) : new Set<string>(),
    !candidates.size || bot.orgAdminVerified ? [] : deps.admin.listGrants(tenant),
  ]);
  const byPerson = Map.groupBy(grants, (grant) => personKey(grant.principalId));
  return accounts.map((m, index) => {
    const email = emails[index];
    const member =
      email &&
      allowed.has(email) &&
      adminStatusFromGrants(byPerson.get(personKey(email)) ?? [], email).role !== "org_admin";
    return {
      id: encodeTeamsUser(m.id),
      ...(m.name ? { name: m.name } : {}),
      ...(member ? { email, member: true } : { member: false }),
    };
  });
}
