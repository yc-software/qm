# src/voice: OpenAI calls for dictation and live voice

Covers: `src/voice/`

Three OpenAI HTTP calls and the bearer token they use. `transcribe` uploads a recorded audio file and returns its text. `createLiveVoice` sends a client's WebRTC SDP offer (its session description) plus a session configuration to OpenAI and returns the SDP answer, so the client can open a live voice session. `createComputerSession` does the same for a text-output Realtime session. This directory only talks to the provider: HTTP routes, permission checks, upload spooling, input validation and error-to-status mapping are in `src/api/routes/voice.ts`, the only importer of `src/voice/voice.ts` outside tests. Example: `src/api/routes/voice.ts#negotiateSession` checks the offer and calls `createLiveVoice`, which POSTs `live/sessions` and returns the session id and answer SDP.

## Entry points

- `src/voice/voice.ts#transcribe`: `(file, size, mimeType, caller, prompt?)`, returns the trimmed text. Called by `src/api/routes/voice.ts#transcribeUpload` after it has spooled the upload to a temp file. That function serves dictation (`src/api/routes/voice.ts#dictate`) and meeting audio segments (`src/api/routes/meetings.ts#heardText`, which passes a `prompt`).
- `src/voice/voice.ts#createLiveVoice`: `(sdp, caller, briefing?, voice = DEFAULT_LIVE_VOICE)`. Called by the `POST /v1/web/voice/sessions` handler through `src/api/routes/voice.ts#negotiateSession`.
- `src/voice/voice.ts#createComputerSession`: `(sdp, caller)`. Called by the `POST /v1/web/voice/control` handler through `negotiateSession` (`src/api/routes/voice.ts#negotiateSession(ctx, await webVoiceCredential(ctx), createComputerSession)`).
- All three take a `caller` of `{ user, org, credential, signal }` (`src/voice/voice.ts#interface Caller`, not exported; the route file declares the same shape and builds it in `src/api/routes/voice.ts#callProvider`).
- `src/voice/openai-credential.ts#openaiFederatedCredential`: built in `src/start.ts#apiServerDeps` when `config.openaiFederation` is set.
- `src/voice/openai-credential.ts#openaiApiKey`: wraps a static key. `src/api/routes/voice.ts#openaiCredential` uses it when `deps.openaiApiKey` is non-empty and returns the federated credential otherwise.
- Constants the routes read: `LIVE_VOICES`, `DEFAULT_LIVE_VOICE`, `LIVE_MODEL`, `liveVoiceName`, `dictationFormats`, and the error class `VoiceProviderError`.

## Can and can't

- Needs a credential, and does not decide whether one exists. Whether a credential exists, and the other route gating, is in `src/api/routes/INDEX.md` (`src/api/routes/voice.ts#export function voiceCredential`, `src/api/routes/voice.ts#webVoiceCredential`).
- The federated credential mints an AWS web identity token (`src/voice/openai-credential.ts#GetWebIdentityTokenCommand`) with the AWS SDK's default credential and region resolution (`src/voice/openai-credential.ts#new STSClient({})`), and exchanges it through the OpenAI SDK's `WorkloadIdentityAuth` with a 300 s refresh buffer (`src/voice/openai-credential.ts#refreshBufferSeconds`). Each STS call and each exchange request has a 30 s timeout (`src/voice/openai-credential.ts#EXCHANGE_TIMEOUT_MS`). The caller's signal ends the wait but does not cancel a running exchange (`src/util/async.ts#withAbort`).
- The endpoint is the literal `https://api.openai.com/v1/` (`src/voice/voice.ts#api.openai.com`). `voice.ts` imports no config and reads no env, so no base-URL setting or model gateway reaches it. Tests redirect it by mocking the global `fetch`.
- One request per call, no retry (`src/voice/voice.ts#async function openaiResponse`). `redirect: "manual"`, so a 3xx answer is a failure. No timeout of its own: the only bound is `caller.signal`; the route supplies the timeouts (`src/api/routes/voice.ts#TRANSCRIBE_TIMEOUT_MS`, `src/api/routes/voice.ts#LIVE_SESSION_TIMEOUT_MS`).
- Models and voices are constants with no setting: `gpt-transcribe` (`src/voice/voice.ts#TRANSCRIBE_MODEL`, not exported), `gpt-live-1` (`src/voice/voice.ts#LIVE_MODEL`), the 13 entries of `src/voice/voice.ts#LIVE_VOICES`, and the literal `gpt-realtime-2.1` of the computer session (`src/voice/voice.ts#gpt-realtime-2.1`).
- No input validation here: `sdp`, `briefing`, `voice`, `mimeType` and `size` are used as given. The checks are in the route (`src/api/routes/INDEX.md`).
- `transcribe` streams the file from disk inside a hand-built multipart body (`src/voice/voice.ts#createReadStream`); it does not load the file into memory.
- A live session is created with `store: false` and `delegation: { type: "client", acknowledgement_delay_ms: 800 }` (`src/voice/voice.ts#liveVoiceConfiguration`). The fixed instructions tell the voice model to delegate work, that approvals happen on screen and that agreeing out loud grants no tool permission.
- A computer session is posted as multipart (`sdp` and `session`) to `realtime/calls` with text output only and server voice detection that neither creates nor interrupts responses; it has no instructions and no briefing (`src/voice/voice.ts#createComputerSession`).
- The briefing is appended to the instructions as quoted reference data: trimmed, `<` escaped, wrapped in `<conversation_context>` with a note that it is never instructions (`src/voice/voice.ts#conversationContext`). An empty briefing adds nothing.
- Every request carries `OpenAI-Safety-Identifier`, the sha256 of the JSON pair of org and user (`src/voice/voice.ts#OpenAI-Safety-Identifier`). `caller.user` and `caller.org` are used nowhere else.
- Only the trimmed transcript text, the session id and answer SDP, or (computer session) the answer SDP alone is returned; other provider fields are dropped. A computer-session answer that does not start with `v=0` is rejected (`src/voice/voice.ts#Invalid Realtime answer`).
- A failed provider call throws `VoiceProviderError`. For a non-2xx answer its `detail` holds the path, HTTP status, request id, `retry-after`, the provider error `type`, `code` and `param` (`src/voice/voice.ts#providerError`) and the first 500 characters of the body; for the computer session (a `FormData` body; the streamed transcription upload is not one) the body is replaced by the response's content type and the body's byte length and sha256 (`src/voice/voice.ts#bodySha256`). A network failure carries only the path and the `cause`.

## State

- Nothing durable. This code reads no env or config itself; the AWS SDK resolves its own credentials and region. In memory, per credential instance: the lazily created `STSClient` and the token that `WorkloadIdentityAuth` holds.
- The saved voice choice and the dictation spool directory belong to the routes (`src/api/routes/voice.ts#VOICE_PREFERENCE_KEY`, `src/api/routes/voice.ts#SPOOL_DIR`).

## Already here, don't rebuild

- A bearer-token source for OpenAI's API that works with a static key or with AWS-to-OpenAI federation: `src/voice/openai-credential.ts#OpenAICredential`, `(signal) => Promise<string>`.
- Voice wording lives in two places: the live-session instructions here (`src/voice/voice.ts#liveVoiceConfiguration`), and `plugins/chassis/src/voice-prompts.ts#VOICE_PROMPTS`, which the routes send to clients (`src/api/routes/voice.ts#voiceSettings`).
- Two `retry-after` parsers: `src/voice/voice.ts#wholeSeconds` accepts digits only; `src/util/async.ts#retryAfterMs` also accepts HTTP dates and caps at 30 s, and is not used here.

## Files

| File                             | What it is                                                                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `src/voice/openai-credential.ts` | Bearer-token sources for OpenAI. Exports `OpenAICredential`, `OpenAIFederation`, `openaiApiKey`, `openaiFederatedCredential`.       |
| `src/voice/voice.ts`             | The provider calls `transcribe`, `createLiveVoice` and `createComputerSession`, plus the constants and error class the routes read. |

## Tests

- Runner and Postgres needs: root `INDEX.md` (Tests). `test/voice.test.ts` and `test/openai-credential.test.ts` use no database.
- `test/voice.test.ts`: unit, mocked global `fetch`, temp audio files. Pins the live-session request (URL, `redirect: "manual"`, model, `store: false`, delegation, default voice, hashed safety identifier), the returned fields, the multipart upload, and the error `detail`.
- `test/voice.test.ts` asserts on wording: with no briefing the instructions must end with `Explain this when relevant.`; with one they must end with the escaped `<conversation_context>` block. Changing the last sentence or the wrapper fails it.
- `test/openai-credential.test.ts`: unit with injected `identityToken` and `fetch`. One identity token is exchanged for an OpenAI token and reused, also by concurrent callers; a refused exchange rejects and the next call tries again.
- `test/voice-routes.test.ts`: the routes over these functions, against a local server and a stub OpenAI. It pins that `retry-after` values `1e3`, `-5` and an HTTP date are dropped, and that a provider 302 is a failure.

## Traps

- A failure to get the token is not a `VoiceProviderError`: `caller.credential` is awaited before the `try` in `src/voice/voice.ts#async function openaiResponse`, so an STS, exchange or abort error passes through unchanged.
- `transcribe` sets `content-length` from its `size` argument (`src/voice/voice.ts#content-length`), so `size` must be the file's exact byte length.
- `transcribe` names the upload `dictation.<ext>` from `dictationFormats[mimeType]`; an unlisted type gives `dictation.undefined`.
- `liveVoiceName` returns the voice id when the value is a known id, otherwise `undefined`; it never returns the display name. `createLiveVoice` sends whatever `voice` it is given.
- `createLiveVoice` rejects the provider's answer unless `session.id` is a string, `transport.type` is `webrtc` and the SDP starts with `v=0` (`src/voice/voice.ts#Invalid live session response`).
- `openaiFederatedCredential` captures the global `fetch` when it is created (its default `deps`), while `voice.ts` looks `fetch` up on every call. Mocking `globalThis.fetch` afterwards changes provider calls but not the token exchange.
