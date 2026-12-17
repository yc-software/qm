import type { CustomModelSpec } from "./custom-providers.ts";
import type { AddressFetch } from "../util/network.ts";

interface OllamaModel {
  name: string;
  capabilities?: string[];
  details?: { context_length?: number };
  context_length?: number;
}

export async function discoverOllamaModels(
  baseUrl: string,
  apiKey: string | undefined,
  fetchImpl: AddressFetch,
): Promise<CustomModelSpec[]> {
  const call = async (path: string, body?: object): Promise<OllamaModel[]> => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Ollama ${path} answered ${response.status}: ${await response.text()}`);
    return ((await response.json()) as { models?: OllamaModel[] }).models ?? [];
  };
  const [available, running] = await Promise.all([call("/api/tags"), call("/api/ps")]);
  const discovered: CustomModelSpec[] = [];
  for (const model of available) {
    if (!model.capabilities?.includes("tools")) continue;
    let loaded = running.find((m) => m.name === model.name);
    if (!loaded) {
      await call("/api/generate", { model: model.name });
      loaded = (await call("/api/ps")).find((m) => m.name === model.name);
    }
    const contextWindow = loaded?.context_length ?? model.details?.context_length;
    discovered.push({
      id: model.name,
      reasoning: model.capabilities.includes("thinking"),
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  return discovered;
}
