import { documentStub, type DocumentInput } from "../core/documents.ts";
import { isModelBudget, isProviderDecision, ProviderTurnError } from "../core/turn-error.ts";
import { errMessage } from "../util/errors.ts";
import { routeLabel, type ModelRoute } from "../model/model-route.ts";
import { credentialProvider } from "../model/pi-models.ts";

export const FALLBACK_CODES = new Set(["refusal", "model_unavailable", "model_budget", "auth", "account", "transient"]);
export const DOCUMENT_REJECTION_CODES = new Set(["context_too_long", "bad_request"]);

export function documentsDroppedNote(documents: readonly DocumentInput[]): string {
  return (
    `The model provider rejected an earlier request in this task while it carried these attachments inline ` +
    `(most likely they exceed the model's context), so they were removed from model input. ` +
    documents.map((document) => documentStub(document)).join(" ") +
    ` If the file matters to the request, tell the person it could not be read in full here and read only the parts you need.`
  );
}

export function fallbackFailed(
  failure: ProviderTurnError,
  primary: ModelRoute,
  fallback: ModelRoute,
  error: unknown,
): ProviderTurnError {
  const own = error instanceof ProviderTurnError ? error.code : "unknown";
  const decided = isProviderDecision(error) ? failure.code : own;
  const ownKey = [
    { route: primary, code: failure.code, message: failure.message },
    { route: fallback, code: own, message: errMessage(error) },
  ].find((side) => side.route.billing === "org_key");
  const ownKeyFailure =
    ownKey && ownKey.code !== "refusal" && (isModelBudget(failure) || isModelBudget(error))
      ? {
          provider: credentialProvider(String(ownKey.route.model.provider)),
          code: ownKey.code,
          message: ownKey.message,
          ...(ownKey.route.sharedBy ? { sharedBy: ownKey.route.sharedBy } : {}),
        }
      : undefined;
  return new ProviderTurnError(
    `${failure.message} — the fallback ${routeLabel(fallback)} also failed: ${errMessage(error)}`,
    {
      code: ownKeyFailure ? "model_budget" : decided,
      retryable: failure.retryable,
      status: failure.status,
      raw: `${failure.raw}\n${error instanceof ProviderTurnError ? error.raw : errMessage(error)}`,
      ...(isProviderDecision(error)
        ? {
            provider: failure.provider ?? String(primary.model.provider),
            sharedBy: failure.sharedBy ?? primary.sharedBy,
          }
        : {
            provider:
              (error instanceof ProviderTurnError ? error.provider : undefined) ?? String(fallback.model.provider),
            sharedBy: (error instanceof ProviderTurnError ? error.sharedBy : undefined) ?? fallback.sharedBy,
          }),
      ownKeyFailure,
    },
  );
}

export function routeFailed(failure: ProviderTurnError, route: ModelRoute): ProviderTurnError {
  return new ProviderTurnError(`${routeLabel(route)}: ${failure.message}`, onRoute(failure, route));
}

export function failedOnRoute(failure: ProviderTurnError, route: ModelRoute): ProviderTurnError {
  const onShare =
    route.sharedBy &&
    !failure.sharedBy &&
    credentialProvider(failure.provider ?? String(route.model.provider)) ===
      credentialProvider(String(route.model.provider));
  return onShare ? new ProviderTurnError(failure.message, onRoute(failure, route)) : failure;
}

function onRoute(failure: ProviderTurnError, route: ModelRoute) {
  return {
    code: failure.code,
    retryable: failure.retryable,
    status: failure.status,
    raw: failure.raw,
    provider: failure.provider ?? String(route.model.provider),
    sharedBy: failure.sharedBy ?? route.sharedBy,
    ownKeyFailure: failure.ownKeyFailure,
  };
}

export function refusalFallbackNote(fromModel: string, toModel: string, refusal: string): string {
  return (
    `[system] Your previous response was blocked or failed at the model provider before it reached the user ` +
    `— these failures can fire spuriously; the user did nothing wrong. ` +
    `The provider's stated reason was: "${refusal}". ` +
    `The turn has been switched from ${fromModel} to ${toModel}. Start your reply by briefly ` +
    `telling the user that ${fromModel} could not answer this request and why (paraphrase the provider's ` +
    `stated reason in plain words), and that you are answering as ${toModel} instead — then answer ` +
    `their message.`
  );
}
