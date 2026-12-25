import { oneShot } from "../agent/agent-run.ts";
import { completeChatRequest, structuredResult } from "../model/chat-completion.ts";
import type { ModelRoutes } from "../model/model-route.ts";
import { InvalidDecision } from "./merge-choices.ts";
import { assertReviewFits, reviewRoom, type MergeReviewers } from "./service.ts";

export function createMergeReviewers(routes: ModelRoutes, workers: number): MergeReviewers {
  return {
    workers,
    async review(system, prompt, signal) {
      const route = await routes.route(routes.baseModelId());
      assertReviewFits(system, prompt, route.model.contextWindow);
      const answer = await oneShot("auto-pilot-review", route.model, route.keys, system, prompt, {
        ...(route.gateway ? { modelGateway: route.gateway } : {}),
        purpose: "judge",
        ...(signal ? { signal } : {}),
      });
      return answer === undefined ? undefined : { answer, model: route.modelId };
    },
    async policy(signal) {
      const route = await routes.utility();
      if (!route) return;
      const { contextWindow, maxTokens } = route.model;
      if (![contextWindow, maxTokens].every((n) => Number.isSafeInteger(n) && n > 0)) return;
      return {
        budget: contextWindow,
        async ask(system, prompt, { schema, decode }) {
          const { tool, instruction } = structuredResult(schema, "judge");
          const available = reviewRoom(contextWindow, 1, `${system}\n\n${instruction}`, JSON.stringify([tool]), prompt);
          const result = await completeChatRequest(
            route,
            {
              max_tokens: Math.min(maxTokens, available),
              messages: [
                { role: "system", content: system },
                { role: "user", content: prompt },
              ],
              response_format: { type: "json_schema", json_schema: { schema } },
              parallel_tool_calls: false,
            },
            signal ?? new AbortController().signal,
            "judge",
          );
          const [reply] = result.choices;
          if (!reply || reply.message.tool_calls) throw new InvalidDecision("expected one policy verdict");
          return { answer: decode(reply.message.content, result.model), model: result.model };
        },
      };
    },
  };
}
