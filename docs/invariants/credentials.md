# Credentials and keychain invariants

Scope: `src/credentials` (keychain grants, asks, connectors, secret drops), the execution path that materializes
credential handles (`src/tools/primitives.ts` `materializeCredentials`, `src/core/orchestrator/credential-catalog.ts`),
cron scripts (`src/cron/script.ts`) and the personal git broker (`src/api/git-http-broker.ts`).

Evidence lives in:

- `test/invariants/credentials-grants.test.ts` — keychain checks against real Postgres (INV-C1…C5, C7).
- `test/invariants/credentials-secret-drop.test.ts` — the drop redeem route end to end (INV-C6).
- `docs/invariants/specs/credentials-grants-model.ts` — exhaustive interleaving model of grant lifecycle
  (`node docs/invariants/specs/credentials-grants-model.ts`). Processes: two executions of one once-grant
  (prepare → commit), a concurrent `mintGrant` (read credential → write grant), `deleteCredential`
  (snapshot+revoke → take), a later re-save of the same slot, and an owner revoke. 555 states; it reports
  ONCE and REVOKED hold and CLOSED is violated, and that CLOSED holds once mint and delete share a
  per-credential lock (375 states).

Tests that fail on current main are the counterexamples; the passing ones back the PROVED verdicts.

| ID  | Invariant                                                                                                                                         | Verdict                                       | Severity |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------- |
| C1  | A once grant releases its secret to at most one execution, even under concurrent use                                                              | PROVED                                        | —        |
| C2  | Revoking a grant stops any execution that has not yet committed it                                                                                | PROVED                                        | —        |
| C3  | A grant materializes only in the scope it names                                                                                                   | PROVED                                        | —        |
| C4  | Only the owner can approve or decline an ask; approval grants only to the asking scope; decline is final                                          | PROVED                                        | —        |
| C5  | Deleting a credential leaves no grant that can reach a later credential in the same slot                                                          | COUNTEREXAMPLE                                | medium   |
| C6  | A secret-drop link is single-use: one submission takes effect, refused ones change nothing                                                        | COUNTEREXAMPLE                                | low      |
| C7  | Connector tokens are keyed by principal and never returned for another principal                                                                  | PROVED (absent admin principal links)         | —        |
| C8  | Revocation takes effect for running background jobs and executions already started                                                                | DOES NOT HOLD, by design                      | low      |
| C9  | A command only materializes the requester's own credentials (personal scope or Open posture) or grants to this conversation's scope / its persona | PROVED by construction, with one noted bypass | —        |

## C1 — once grants are single-use

Statement: for a grant with `mode: "once"`, at most one execution receives its materialized secret.

Location: `keychain.ts` `prepareMaterialize` / `claimOnceGrant`; `primitives.ts` `materializeCredentials`.

Argument: `materializeCredentials` decrypts during `resolve()` but hands env and files to the sandbox only after every
`commit()` returns, and throws on any failure. `commit` → `claimOnceGrant` runs inside `DurableMap.update`, which is
`SELECT … FOR UPDATE` + write in one transaction, compare-and-setting `active, unused → used`. Concurrent commits
serialize on the row; all but one see `used` and throw 410. An execution may carry at most one once-grant, committed
last, so a later failing commit cannot burn it. Checked: 12 concurrent prepare+commit on Postgres, exactly one wins;
the model's ONCE property holds over all interleavings.

## C2 — revocation before commit wins

Statement: if the owner revokes (or the credential is deleted / rotated) after `prepareMaterialize` but before
`commit`, the execution fails and gets nothing.

Location: `prepareMaterialize.commit` re-runs `authorizedGrant` and compares `updatedAt`/`secretEnc`.

Verdict: PROVED (test + model property REVOKED).

## C3 — grants are scope-bound

Statement: `prepareMaterialize(grantId, scope)` succeeds only when `grant.audienceScopeId === scope`, both at prepare
and at commit. The catalog only offers grants from `grantsForScope(scopeId)` and the turn's persona scope.

Verdict: PROVED (test; both checks are direct equality on the stored row).

## C4 — ask decisions

Statement: `approveAsk` mints only via `mintGrant`, which requires `samePerson(cred.ownerId, ownerId)`, and always
targets `ask.requesterScopeId`; `declineAsk` checks the owner; both run under the per-ask advisory lock and require
`status === "pending"`, so a declined ask can never be approved. `keychain-approval.ts` `decide` additionally requires
the deciding person to be the ask's owner and both people to still belong to the requesting scope.

Verdict: PROVED (test). Note: the org-admin route `POST /v1/admin/keychain/grants` (`createAdminKeychainGrant`) passes
the credential's own `ownerId` into `createGrant`, so an admin can grant any person's credential to any scope. That is
an intended admin power, but it means "only the owner can grant" holds only for non-admin paths.

## C5 — delete does not close grants minted concurrently (COUNTEREXAMPLE)

Statement: after `remove` / `deleteConnectorToken` returns, no grant created before or during the delete can
materialize any credential stored later in the same slot.

Location: `keychain.ts` `deleteCredential` and `mintGrant`.

Violation: `deleteCredential` revokes the active grants it sees in a snapshot, then takes the credential row.
`mintGrant` reads the credential, then writes the grant. Nothing orders the two, and credential ids are deterministic
(`credId(owner, service, slot)`, `oauthId(host, owner, accountType)`). Trace (minimal, from the model and reproduced
on Postgres):

1. `mintGrant` reads the credential (exists).
2. `deleteCredential` snapshots grants (none yet), revokes nothing, deletes the credential.
3. `mintGrant` writes an active standing grant to channel S.
4. The owner later saves the same service/env key (or reconnects the same connector): same id.
5. `grantsForScope(S)` offers the new secret to S, although the owner deleted the credential after sharing.

Callers of `mintGrant`: `createGrant`, `approveAsk`, persona `attachCredential`, the admin grant route, secret-drop
redeem. Every one needs the owner's (or an admin's) action, so a third party cannot force the race; impact is a
deleted-then-re-added credential reaching a scope the owner believes was cut off. Fix direction: take a per-credential
advisory lock in both `mintGrant` and `deleteCredential` (the model shows CLOSED then holds), or have
`deleteCredential` revoke by `credentialId` after the take and have `authorizedGrant` reject grants older than the
credential's `createdAt`.

## C6 — concurrent drop submissions (COUNTEREXAMPLE)

Statement: one drop link stores exactly one secret, and the submission that gets 404 "already used" changes nothing.

Location: `src/api/routes/secret-drop.ts` `redeemDrop`.

Violation: the route peeks, calls `keychain.save`, and only then consumes the link (`drops.redeem`, an atomic
`DELETE … RETURNING`). Concurrent submissions all save; one wins the take and gets 200 plus the grant; the others get
404 but their secret may be the one left stored and served to the granted conversation. The test submits one link 6
times in parallel per round; every round on main ends with a 404'd value stored. Only the link's owner can submit
(owner header + link token), so this is an integrity/UX defect (double-click, retry), not an access breach. Fix
direction: consume first (take, then save; on save failure re-insert the record), or serialize on the drop id.

## C7 — connector tokens per principal

Statement: `connectorAccessToken(host, P)` returns only a token stored for P or one of P's linked aliases;
disconnecting P's connector does not affect Q's.

Location: `connectorRecord`, `putConnectorToken`, `connector-token.ts` `envKey`.

Verdict: PROVED for unlinked principals (test). Cross-principal reach exists only through admin principal links
(`personIds`), which is the design. The operator fallback env key `VAULT_TOKEN_<HOST>__<PRINCIPAL>_<hash>` disambiguates
principals that normalize alike by an 8-hex-digit hash of the raw id. The shared operator fallback token
(`VAULT_TOKEN_<HOST>`) is handed to any principal whose own connection is missing on a configured fallback host; that is
intended but means "never another principal's token" does not cover the operator's token.

## C8 — revocation and running work

Statement checked: revoking a grant or declining an ask takes effect immediately, including for running background
jobs and crons.

Verdict: holds for new materializations only. Credentials are resolved per command (`resolveCommandCredentials` at
each execute, and at each cron script fire), so the next command or cron fire after a revoke is refused. An execution
that already committed (including a background job, which keeps its env for its lifetime) keeps the secret it was
given, and a broker capability token (`AGENT_CREDENTIAL_TOKEN`) stays valid until its `exp` even if the Open posture
that justified a personal git handle is later withdrawn. This is inherent to handing a secret to a process; recorded
so callers don't assume otherwise.

## C9 — who can materialize what

Statement: a command materializes only (a) the actor's own credentials, when the scope is the actor's personal scope
or an Open conversation the actor is a current member of, (b) grants whose audience is this scope or the turn's
persona scope, (c) org service credentials allowed for the scope, (d) the actor's own connectors under (a).

Location: `credential-catalog.ts` (`ownCredentialsAllowed`, `authorizeOwnerCredentials`, `registerKeychainCredentials`,
`registerConnectorCredentials`, `registerServiceCredentials`), `primitives.ts` `pickCredentials`.

Verdict: PROVED by construction: every handle a command can name comes from the per-turn catalog, which is built only
from those four sources, and each `resolve()` re-checks its source. Personal credentials in shared scopes are placed on
scratch computers (`placeCredential` → `scratchOnly`). Persona-attached credentials reach anyone who may wear the
persona, which `docs/personas.md` documents. Observation: `git-http-broker.ts` calls
`materializeOwnById(actor, id, personalScope(actor))` with a synthesized personal scope, so that function's scope check
is vacuous on the git path; the real gate is that the broker token lists the personal handle only when
`ownCredentialsAllowed` held at mint time.
