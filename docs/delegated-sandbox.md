# Delegated computers

The `delegated` sandbox backend gives a person a computer that their organization's own
service runs for them: typically a developer box with their checkout, data and
credentials already on it. QM never holds cloud credentials for it. Every request names
the person the computer belongs to in an assertion QM signs, and the service decides
whether to honour it.

It is optional and never the default backend: `SANDBOX_BACKEND=delegated` is refused,
and it does not keep tenants apart, so only single-tenant deployments can use it.

## Who can use one

A delegated computer acts as the person who created it, so QM only lets that person make
or use it, in their own private conversation with QM. It cannot back a channel, a group,
a background job with private credentials, a swarm, or a disposable scratch computer.
QM signs for the computer's creator, never for whoever happens to be in the turn.

## Configuration

| Variable                        | Meaning                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------ |
| `DELEGATED_SANDBOX_URL`         | The service endpoint. Also the assertion audience.                             |
| `DELEGATED_SANDBOX_SIGNING_JWK` | QM's private ES256 (P-256) JWK. Secret.                                        |
| `DELEGATED_SANDBOX_HOME_DIR`    | Home directory of the person's account on the computer (default `/home/user`). |

The service pins QM's public key by `kid`, the RFC 7638 SHA-256 thumbprint of the
public JWK. To print it:

```sh
node --input-type=module -e 'import { delegatedSigningKey } from "./src/sandbox/delegated-sandbox.ts"; console.log(JSON.stringify((await delegatedSigningKey(JSON.parse(process.env.DELEGATED_SANDBOX_SIGNING_JWK))).publicJwk))'
```

The creator must resolve to an email principal (see [principal-links.md](./principal-links.md)).

## Protocol

Each call is `POST DELEGATED_SANDBOX_URL` with a JSON body and
`Authorization: Bearer <JWT>`. The JWT is ES256 with header `kid`, and claims:

- `sub`: the creator's email; `aud`: the URL; `iat`, `exp` (60 s later); `jti`.
- `bh`: base64url SHA-256 of the exact request body, so an assertion is good for that
  one request only.

Errors are non-2xx with `{"error": {"code", "message", "hint"}}`.

| `action`  | Body                             | Reply                                                                                                                                                              |
| --------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list`    |                                  | `{stacks: [{name, ready, lastStatus, activeJobId?}]}` for the asserted person                                                                                      |
| `create`  | `requestId`, `name`              | `{jobId}` or `{alreadyRunning: {name, ready}}`                                                                                                                     |
| `get_job` | `jobId`, `cursor`, `waitSeconds` | `{status, events: [{type, step?, detail?}], nextCursor, error?}`; `status` is `queued`, `running`, `succeeded`, `succeeded_with_warnings`, `failed` or `cancelled` |
| `exec`    | `name`, `script`, `timeoutSec`   | `{code, timedOut, stdoutBase64, stderrBase64}`; runs `script` with bash as the person                                                                              |
| `destroy` | `requestId`, `name`, `reason`    | any 2xx; `devbox_not_found` counts as done                                                                                                                         |

QM builds files, process sessions and exports on `exec`. Requests and responses stay
under 6 MB (QM moves files in 3 MiB chunks), the AWS Lambda function URL payload limit,
since that is the expected host.
