import type { SignOffStep } from "../tools/sign-off.ts";
import { scopeLabel, type Destination, type IncompleteInput, type ScopeId } from "../types.ts";
import type { CreateWebhookInput } from "./webhook-store.ts";
import type { Webhook } from "../triggers/types.ts";

type WebhookDecision = {
  operation: "register or enable webhook";
  title?: string;
  action: string;
  owner: string;
  ownerScopeId: ScopeId;
  destination: Destination | null;
  filters: Webhook["filters"];
  verification: { scheme: Webhook["verification"]["scheme"]; signingMaterial: "supplied (hidden)" };
};

export function webhookSignOff(input: CreateWebhookInput, home: ScopeId | undefined, key: string): SignOffStep {
  const {
    destination,
    verification: { scheme, secret },
  } = input;
  const details = {
    title: input.title,
    action: input.action,
    owner: input.owner,
    ownerScopeId: scopeLabel(input.ownerScopeId),
    destination: destination
      ? {
          ...destination,
          ...(destination.audienceScopeId ? { audienceScopeId: scopeLabel(destination.audienceScopeId) } : {}),
        }
      : null,
    filters: (input.filters ?? []).map(({ path, in: values }) => ({ path, in: values })),
  };
  const repeatsSecret = (value: unknown): boolean => {
    if (typeof value === "string") return !!secret && value.includes(secret);
    return !!value && typeof value === "object" && Object.values(value).some(repeatsSecret);
  };
  const unavailable = (incompleteInput: IncompleteInput): SignOffStep => ({
    summary: "Register webhook",
    key,
    decision: null,
    incompleteInput,
  });
  if (!secret) return unavailable("verification");
  if (repeatsSecret([details, home, scheme])) return unavailable("repeated_secret");
  if (
    Object.keys(destination ?? {}).some(
      (field) => !["type", "target", "account", "audienceScopeId", "threadTs"].includes(field),
    )
  )
    return unavailable("destination");
  if (input.filters?.some((filter) => Object.keys(filter).some((field) => field !== "path" && field !== "in")))
    return unavailable("omitted");
  return {
    summary: `Register webhook ${JSON.stringify(input.title ?? "")}${home ? ` for ${home}` : ""}`,
    key,
    decision: {
      operation: "register or enable webhook",
      ...details,
      verification: { scheme, signingMaterial: "supplied (hidden)" },
    } satisfies WebhookDecision,
  };
}
