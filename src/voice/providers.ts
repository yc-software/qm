import { isModelProvider, MODEL_PROVIDERS, type ModelProvider } from "../model/provider-endpoints.ts";
import { elevenlabs } from "./elevenlabs.ts";
import { openai } from "./openai.ts";
import type { VoiceProvider } from "./provider.ts";

const REGISTRY = { openai, elevenlabs } as const;

type VoiceOnlyProvider = Exclude<keyof typeof REGISTRY, ModelProvider>;
export type CredentialProvider = ModelProvider | VoiceOnlyProvider;

const VOICE_ONLY_PROVIDERS = Object.keys(REGISTRY).filter((id) => !isModelProvider(id)) as VoiceOnlyProvider[];

export const VOICE_PROVIDERS: readonly VoiceProvider[] = Object.values(REGISTRY);
export const CREDENTIAL_PROVIDERS: readonly CredentialProvider[] = [...MODEL_PROVIDERS, ...VOICE_ONLY_PROVIDERS];
export const VOICE_KEY_ENV: readonly string[] = VOICE_ONLY_PROVIDERS.map((id) => REGISTRY[id].apiKey.env);

export function voiceOnlyProvider<Id extends VoiceOnlyProvider>(id: Id): (typeof REGISTRY)[Id] {
  return REGISTRY[id];
}

export function isCredentialProvider(value: unknown): value is CredentialProvider {
  return (CREDENTIAL_PROVIDERS as readonly unknown[]).includes(value);
}

export function voiceApiKeysFromEnv(env: NodeJS.ProcessEnv): Partial<Record<CredentialProvider, string>> {
  return Object.fromEntries(
    VOICE_ONLY_PROVIDERS.flatMap((id) => {
      const apiKey = env[REGISTRY[id].apiKey.env]?.trim();
      return apiKey ? [[id, apiKey]] : [];
    }),
  );
}
