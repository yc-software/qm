# Capability token encoding and rollout

Room capabilities carry participant assertions for authorization. Large rosters appear
in both the publishing and keychain audiences, so uncompressed tokens can exceed HTTP
header limits before a request reaches core. Increasing core's header limit does not
fix limits imposed by upstream proxies.

`CAPABILITY_TOKEN_COMPRESSION=1` enables compression of claim payloads larger than
4096 bytes for every capability audience. The signed envelope contains a base64url
raw-DEFLATE payload. Verification authenticates the envelope before inflating it,
limits decoded claims to 1 MiB, and applies the existing claim checks. Small tokens
retain their existing encoding. Tokens remain self-contained across replicas and
restarts; no authorization state is moved into a process-local cache. Compression
reduces roster repetition but is not a fixed-size token: unusually large or poorly
compressible claims can still exceed a deployment's header limit.

Compression is off by default for a staged protocol rollout:

1. Keep `CAPABILITY_TOKEN_COMPRESSION` unset or `0` while deploying this verifier to
   every core API replica, worker, and separately deployed egress proxy. Complete the
   blue-green drain of older replicas before enabling issuance.
2. Refresh saved copies of the file upload helper from `/v1/files/upload-client`;
   older copies cannot decode compressed tokens.
3. Set `CAPABILITY_TOKEN_COMPRESSION=1` on every process that issues capabilities,
   including core and workers, and restart them. New turns receive compact tokens;
   already-issued oversized tokens are not rewritten, so retry in a new turn.

To disable issuance, set the switch to `0`. Both encodings remain readable regardless
of that switch. Do not roll verifiers back to a version predating compression until
all compressed tokens have expired or been revoked. Sandbox tokens live 48 hours by
default (see below); other capability audiences may have longer lifetimes, so inventory those
before rolling back. Leaving the updated verifiers in place is the safe rollback.

## Sandbox token lifetime

Turn tokens handed to sandboxes (agent API, credential broker, egress proxy, OAuth
consent) expire 48 hours after the turn starts, which bounds how long background jobs
launched by that turn keep their access. Set `SANDBOX_CAPABILITY_TTL_HOURS` on every
process that issues capabilities to change it: a positive number of hours, or `0` /
`none` for no expiry (`exp: 0`). The value is read
once at startup; an invalid value fails startup. Tokens already issued keep the
lifetime they were minted with. Revocation and scope checks still apply to
non-expiring tokens. This does not remove run/lease, background-job, provider, or
credential lifetime limits. Non-expiring bearer tokens increase exposure if leaked;
keep the default unless background work requires longer access.

A turn token carries `personAuthority` when the turn acts for a person: their own turn, a
fire of a cron, loop, webhook or monitor they own, or a subagent of either, when everyone who
will see its output is inside the organization. A background job keeps its turn's authority
until the token expires, except that when the directory or identity store confirms an external
or non-internal participant in a shared room mid-turn, internal room claims (`personAuthority`,
`members`, `keychainMembers`, `credentials`, `actAsActor`, `ownerConnections`,
`internalAudience`, `browserModel`, `browserAccount`, and non-room `memory`) are stripped on
subsequent requests, confirmed-external room tokens are restricted to room-scoped memory,
conversation, read-only skill/file/pin reads, file uploads, and surface context routes (all other
HTTP routes return `403`), and transient audience-lookup failures fail closed (HTTP `503` and
in-process external-room restriction) until the room is confirmed all-internal again. Steps that
need the person's sign-off raise an approval card instead of reading the token.

Deploy the updated verifier to every core and worker, and any separately deployed
egress proxy, before enabling no expiry. Older verifiers reject `exp: 0`.
Changing the setting affects newly issued tokens only; rotate the signing secret
if existing non-expiring tokens must be invalidated.

## Egress deny-all claim

An egress proxy capability token carries `egress.denyAll: true` with an empty
`allowedHosts` array when a turn's effective egress policy denies all outbound hosts
and `API_BASE_URL` is unset (when `API_BASE_URL` is set, the token carries
`allowedHosts: [<core host>]` without `denyAll`, which older verifiers already
restrict to the control-plane host).

Deploy the updated egress proxy verifier before upgrading core on any deployment
that runs a separate egress proxy without `API_BASE_URL`; older verifiers ignore
`denyAll` and treat an empty `allowedHosts` array as unrestricted. Do not roll the
egress proxy back past this verifier while such tokens remain live.
