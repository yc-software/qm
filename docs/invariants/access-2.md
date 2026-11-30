# Access boundaries, part 2: capability tokens, self-API, crons, personas, projects, admin, tenants

Scope: `src/auth/{capability-token,signed-token,source-auth,self-read-audience}.ts`, the route table in
`src/api/routes/index.ts` and its gate in `src/api/server.ts`, crons/webhooks (`src/api/control-service.ts`,
`src/api/cron-administration.ts`), personas, projects, admin capability gating and tenant binding.
Session/file/memory reads were covered in part 1 and are not repeated here.

## Route inventory

`docs/invariants/specs/access-2-route-authz.ts` loads the live route table and prints each route's auth mode,
asserted actor, admin gate and the authorization helpers its handler calls; the output is checked in as
`docs/invariants/specs/access-2-routes.tsv`. On main at 03346a7: 411 routes, of which 246 accept a
control-plane capability token (`auth: "either"`), 5 require a token of one exact audience, 140 accept only
source auth (trusted surfaces, which assert the principal) and 20 are public.

How a capability request is authorized (`server.ts` `gate` → `verifyCapability`): signature and expiry
(`verifyCapabilityToken`), the principal is still an active internal user, a published-app token's app is
still running and owned by the actor, `app.authorizesCapabilityScope` re-checks that the actor may act in the
token's scope _now_, and the route's audience matches. After that the gate does not know which resource the
call touches, so every `either` handler must scope its own target. The handlers fall into three patterns:

- actor-scoped: the handler ignores the asserted `principalId` and uses `capability.actorId`
  (crons, projects, personas, skills, apps). Authority then follows the actor across all of their scopes.
- room-scoped self reads via `resolveSelfRead`/`selfReadAudience` (skills, spend, contexts, channels,
  connector status, cron script-trial output): in a shared room only that room's items are returned.
- admin: `withAdmin` routes additionally pass `capabilityAdminDenied` (control-plane audience, person
  authority, portal-only actions, private reads only from a personal scope or an Open conversation).

## Invariants

| #   | Invariant                                                                                                                                                                                                                                                                                  | Location                                                                                                                                | Verdict                                                                                                                                                                                               | Severity |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| I1  | An expired capability token is refused by every route that accepts capability auth.                                                                                                                                                                                                        | `capability-token.ts` `verifyCapabilityToken`; `server.ts` `verifyCapability`                                                           | PROVED (exhaustive over the route table)                                                                                                                                                              | high     |
| I2  | A token signed with any other secret is refused by every such route.                                                                                                                                                                                                                       | `signed-token.ts` `verifySignedPayload`                                                                                                 | PROVED (exhaustive)                                                                                                                                                                                   | high     |
| I3  | Tokens that never expire (`exp: 0`, allowed only for control-plane, oauth-consent, credential-broker, egress-proxy and sandbox-model audiences) cannot reach a route outside their audience; a sandbox-model token is refused by all 246 control-plane routes.                             | `verifyCapabilityToken`; `gate` audience check                                                                                          | PROVED (exhaustive for sandbox-model)                                                                                                                                                                 | med      |
| I4  | A self read made from a shared room returns the actor's resources only from that room or org-wide, never from the actor's other private scopes.                                                                                                                                            | `self-read-audience.ts`; crons: `control-service.ts` `listCrons`/`getCron`/`getCronRuns`; projects: `routes/projects.ts` `listProjects` | COUNTEREXAMPLE                                                                                                                                                                                        | med      |
| I5  | Self-API mutations that change what runs in other people's conversations require a turn carrying a person's authority.                                                                                                                                                                     | personas/skills routes                                                                                                                  | one finding reported privately                                                                                                                                                                        | —        |
| I6  | Every capability-accepting route binds its tenant from the token, never from a URL key or "no tenant".                                                                                                                                                                                     | `request-tenant.ts` `withRequestTenant`; route `tenant` field                                                                           | PROVED (exhaustive static check)                                                                                                                                                                      | high     |
| I7  | A cron is administered (get runs, patch, run, retarget, delete) only by its owner, a persona manager, a write grantee on a non-personal cron, or an org admin with person authority; a personal-scope cron is never grant-administered; a task rewrite by a non-owner transfers ownership. | `cron-administration.ts` `canAdministerCron`, `control-service.ts` `cronTaskRewrite`                                                    | PROVED by case analysis below; one related finding reported privately                                                                                                                                 | —        |
| I8  | Webhook task/title edits are owner-only (or org admin); an administrator who is not the owner is refused.                                                                                                                                                                                  | `control-service.ts` `editWebhook`                                                                                                      | PROVED by reading (two sequential guards, no other write path in `routes/webhooks.ts`)                                                                                                                | med      |
| I9  | Admin routes reached with a capability require the control-plane audience and person authority; portal-only actions are always refused to the agent.                                                                                                                                       | `server.ts` `capabilityAdminDenied`                                                                                                     | PROVED by reading (checks run before any branch that returns null)                                                                                                                                    | high     |
| I10 | Admin private-content reads are gated on the token's _scope_ kind, not on where the turn delivers. A person-authority automation turn in a personal scope whose destination is a shared room passes the gate.                                                                              | `capabilityAdminDenied`                                                                                                                 | UNPROVEN as a bug: documented behaviour (the cron tool tells the agent to get the owner's consent before such a cron posts outside their DM). Noted as a model-enforced, not code-enforced, boundary. | low      |

### I1–I3, I6 evidence

`test/invariants/access-2-token-refusal.test.ts` reads `rawRoutes`/`apiRoutes` at run time, fills path
parameters, and sends an expired token, a foreign-signed token and an `exp: 0` sandbox-model token to every
concrete capability route (248 routes); all are refused with 401, or 403 from the blob routes that verify their
own grant. The same file asserts statically that no capability-accepting route has `tenant: "none"` or a
URL-keyed tenant. Both pass on main. Gap: the two `match:`-style capability routes (cron by id, git broker) are
covered by the static check but not by the request sweep.

### I4 counterexample

`test/invariants/access-2-self-read-audience.test.ts` (fails on main). U1 creates a cron in `personal:U1` and
a project. From private channel C (members U1, U2) a turn by U1 calls:

- `GET /v1/crons` → lists the personal-scope cron with its full task text;
- `GET /v1/crons/:id` → returns it;
- `GET /v1/crons/:id/runs` → 200, including the last fire note;
- `GET /v1/projects` → lists the private project and its members.

The same turn asking `GET /v1/skills` or `GET /v1/contexts` gets only room items, and the cron script-trial
path already withholds output unless `selfReadAudience` says the room may see it. Cron and project listings
do not apply that rule, so the agent is handed private-scope content in a conversation whose audience
includes other people. Fix direction: filter administered crons and projects through `selfReadAudience`
(owner-scope equal to the room, or org), or return them without task text in shared rooms.

### I7 case analysis

`canAdministerCron` returns true only via: (a) `ownsCron` (same person as owner, and if the owner scope is
membership-controlled, a manager of it; scope-owned crons require current membership / persona management);
(b) persona manager of a persona-scope cron; (c) `createdBy` passes (a); (d) a `write` artifact grant whose
grantee scope the actor can currently write. Branch (d) is unreachable for `personal:` and scope-acting crons
because of the early return. `personOrOwningBot` restricts bot actors to crons they own and that were made by
bot work. `administersCron` adds org admin only through `asOrgAdmin`, which refuses bot actors and tokens
without person authority. Every capability cron mutation in `control-service.ts` calls `administersCron`
first. Covered by existing tests in `test/capability-routes.test.ts`; one consequence of branch (d) is reported
privately.

The repository forbids code comments, so the invariant statements and violating traces live here and in the test titles.

## Files

- `test/invariants/access-2-token-refusal.test.ts` — I1, I2, I3, I6 (passes)
- `test/invariants/access-2-self-read-audience.test.ts` — I4 counterexample (fails on main)
- `test/support/invariants-access-2.ts` — shared server and token helpers
- `docs/invariants/specs/access-2-route-authz.ts`, `access-2-routes.tsv` — route inventory
