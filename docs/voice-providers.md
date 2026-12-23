# Voice providers

QM uses speech models in two places: **dictation**, where a client uploads a recording and core returns its text, and **live voice** (Talk to QM), where a client holds a call with the provider in a session core creates. A provider can offer either or both.

| Provider   | Dictation | Live voice | Key                                                                    |
| ---------- | --------- | ---------- | ---------------------------------------------------------------------- |
| OpenAI     | yes       | yes        | `OPENAI_API_KEY`, or workload identity (`OPENAI_IDENTITY_PROVIDER_ID`) |
| ElevenLabs | yes       | no         | admin Onboarding page, or `ELEVENLABS_API_KEY`                         |

An organization admin saves the ElevenLabs key under **Settings → Onboarding → Base model**, by picking **ElevenLabs (voice only)** as the provider and keeping the current base model. It is stored like the other provider keys, per organization, and never switches chat off the model gateway. The key needs only the Speech to Text permission. Without a key a provider's models are not offered.

Each person picks their own models in Settings on the web or in the iOS app. A person who never picked, or whose pick is no longer offered, gets the first model of the first configured provider, in the order of the registry. Meeting recordings and the Mac app's Live Control always use OpenAI.

`GET /me` lists the companies that can receive a person's audio in `audioRecipients`. A client that asks people for consent sends the names they agreed to as `?recipients=` on `POST /api/dictation` and `POST /api/voice/sessions`, and core answers 409 `recipient_not_agreed` instead of sending audio to anyone else.

## Add a provider

1. Write `src/voice/<name>.ts` exporting a `VoiceProvider` (`src/voice/provider.ts`): its id and display name, how it gets its credential, and `dictation` and `live` with their models. A provider that is not also a chat provider declares `apiKey`: the environment variable name and a request that checks a key without being billed. Report failures as `VoiceProviderError`, so rate limits, rejected requests and unreadable recordings reach people the same way for every provider.
2. Register it in `src/voice/providers.ts`. The key storage, admin page, model lists, recipients and routes follow from the registry.
3. Name it in `ios/PRIVACY.md` and in the microphone text in `ios/project.yml`, which Apple requires to name who receives audio.

`live.connect` returns a WebRTC answer, and the clients speak OpenAI's Live API events over its data channel (`plugins/web-ui/src/voice/bridge.ts`). A provider with another transport or event protocol needs a client transport first.
