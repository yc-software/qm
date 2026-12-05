import { z } from "zod";
import { readBoundedText } from "../util/bytes.ts";
import { swallow } from "../util/errors.ts";
import { gatewayKey, gatewayRoot, type ModelGatewayTransportConfig } from "./provider-endpoints.ts";

const MAX_BYTES = 65_536;
const DAILY = new Set(["1d", "24h"]);

const keyInfo = z.object({
  info: z.object({
    budget_limits: z
      .array(
        z.object({ budget_duration: z.string(), max_budget: z.number(), reset_at: z.iso.datetime({ offset: true }) }),
      )
      .nullish(),
    budget_limits_usage: z.record(z.string(), z.object({ current_spend: z.number() })).nullish(),
  }),
});

export async function gatewayDailyBudgetReset(
  config: ModelGatewayTransportConfig,
  fetcher: typeof fetch = fetch,
): Promise<Date | undefined> {
  try {
    const response = await fetcher(`${gatewayRoot(config.url)}/key/info`, {
      headers: { [config.apiKeyHeader]: gatewayKey(config) },
      signal: AbortSignal.timeout(3_000),
      redirect: "error",
    });
    if (!response.ok) return undefined;
    const body = await readBoundedText(response, MAX_BYTES, () => new Error("Gateway key info exceeds size limit"));
    const parsed = keyInfo.safeParse(JSON.parse(body));
    if (!parsed.success) return undefined;
    const { budget_limits: windows, budget_limits_usage: usage } = parsed.data.info;
    const spent = (windows ?? []).find(
      (w) => DAILY.has(w.budget_duration) && (usage?.[w.budget_duration]?.current_spend ?? 0) >= w.max_budget,
    );
    return spent && new Date(spent.reset_at);
  } catch (error) {
    swallow("model: gateway key info unavailable for the budget reset time", error);
    return undefined;
  }
}
