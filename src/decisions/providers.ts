import { posix } from "node:path";
import { type DecisionBackend, type DecisionProvider, type DecisionQuestion } from "./decisions.ts";
import { modelGatewayHeaders, type ModelGatewayTransportConfig } from "../model/provider-endpoints.ts";
import { publicFetch, type AddressFetch } from "../util/network.ts";
import type { Tenant } from "../tenants/context.ts";
import { asError } from "../util/errors.ts";

const MAX_RESPONSE_BYTES = 1_000_000;

async function readCapped(response: Response): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    if (size + chunk.byteLength > MAX_RESPONSE_BYTES) {
      const prefix = Buffer.concat([...chunks, Buffer.from(chunk.subarray(0, 300))])
        .subarray(0, 300)
        .toString("utf8");
      throw new Error(`classifier HTTP ${response.status}: response over ${MAX_RESPONSE_BYTES} bytes: ${prefix}`);
    }
    size += chunk.byteLength;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const sample = (value: unknown) =>
  String((typeof value === "string" ? value : JSON.stringify(value)) ?? value).slice(0, 500);

function parseJson(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`classifier returned invalid JSON: ${sample(text)}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`classifier returned a non-object JSON body: ${sample(text)}`);
  return parsed as Record<string, unknown>;
}

function normalize(
  probabilities: Record<string, unknown>,
  options: Record<string, string>,
  response: unknown,
): Record<string, number> {
  const unknown = Object.keys(probabilities).filter((k) => !Object.hasOwn(options, k));
  if (unknown.length)
    throw new Error(`classifier returned unconfigured options ${unknown.join(", ")}: ${sample(response)}`);
  const out: Record<string, number> = {};
  let total = 0;
  for (const key of Object.keys(options)) {
    const p = probabilities[key];
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0)
      throw new Error(
        `classifier returned an invalid probability for ${key}: ${String(JSON.stringify(p) ?? p).slice(0, 200)} in ${sample(response)}`,
      );
    out[key] = p;
    total += p;
  }
  if (!(total > 0) || !Number.isFinite(total))
    throw new Error(`classifier returned no usable probabilities: ${sample(response)}`);
  for (const key of Object.keys(out)) out[key] = out[key]! / total;
  return out;
}

async function postJson(
  fetchImpl: AddressFetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
  const text = await readCapped(response);
  if (!response.ok) throw new Error(`classifier HTTP ${response.status}: ${text.slice(0, 300)}`);
  return parseJson(text);
}

function choiceProbabilities(answer: unknown): Record<string, unknown> {
  const a = (answer ?? {}) as { probabilities?: unknown };
  if (!Array.isArray(a.probabilities)) return (a.probabilities ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const p of a.probabilities as ({ value?: unknown; probability?: unknown } | null)[]) {
    if (!p || typeof p !== "object") throw new Error(`malformed probability entry: ${sample(answer)}`);
    const key = String(p.value);
    if (Object.hasOwn(out, key)) throw new Error(`duplicate probability for ${key}: ${sample(answer)}`);
    out[key] = p.probability;
  }
  return out;
}

type Questions = Record<string, DecisionQuestion>;
const typesafeQuestions = (questions: Questions) =>
  Object.fromEntries(
    Object.entries(questions).map(([k, q]) => [k, { type: "choice", instructions: q.question, criteria: q.options }]),
  );
const byKey = (answers: unknown) => (k: string) => ((answers ?? {}) as Record<string, unknown>)[k];

function messageContent(body: Record<string, unknown>): string {
  const content = (body.choices as { message?: { content?: string } }[] | undefined)?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error(`classifier returned no message content: ${sample(body)}`);
  return content;
}

const chatJsonInstructions = (questions: Questions) =>
  [
    "Answer each question about the state the user sends, giving every option a probability from 0 to 1; a question's probabilities sum to 1.",
    ...Object.entries(questions).map(
      ([key, q]) =>
        `\n${key}: ${q.question}\n${Object.entries(q.options)
          .map(([option, description]) => `- ${option}: ${description}`)
          .join("\n")}`,
    ),
    `\nReply with only this JSON object, replacing each 0 with that option's probability:\n${JSON.stringify(
      Object.fromEntries(
        Object.entries(questions).map(([key, q]) => [
          key,
          Object.fromEntries(Object.keys(q.options).map((o) => [o, 0])),
        ]),
      ),
    )}`,
  ].join("\n");

const PROTOCOLS: Record<
  DecisionProvider["protocol"],
  {
    path: string;
    request: (model: string, questions: Questions, state: string) => unknown;
    answers: (body: Record<string, unknown>) => (key: string) => unknown;
  }
> = {
  decisions: {
    path: "/decisions",
    request: (model, questions, state) => ({
      model,
      questions: Object.entries(questions).map(([name, q]) => ({
        type: "choice",
        name,
        instructions: q.question,
        choices: Object.entries(q.options).map(([value, description]) => ({ value, description })),
      })),
      input: state,
    }),
    answers: (body) => {
      if (!Array.isArray(body.answers)) throw new Error(`decisions response has no answers array: ${sample(body)}`);
      return (k) => (body.answers as ({ name?: string } | null)[]).find((a) => a?.name === k);
    },
  },
  systemone: {
    path: "/systemone",
    request: (model, questions, state) => ({ model, questions: typesafeQuestions(questions), state }),
    answers: (body) => byKey(body.answers),
  },
  "chat-json": {
    path: "/chat/completions",
    request: (model, questions, state) => ({
      model,
      messages: [
        { role: "system", content: chatJsonInstructions(questions) },
        { role: "user", content: state },
      ],
      response_format: { type: "json_object" },
    }),
    answers: (body) => {
      const content = messageContent(body);
      const parsed = parseJson(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
      return (k) => ({ probabilities: parsed[k] });
    },
  },
  "chat-completions": {
    path: "/chat/completions",
    request: (model, questions, state) => ({
      model,
      messages: [],
      typesafe: { questions: typesafeQuestions(questions), state },
    }),
    answers: (body) => {
      const content = messageContent(body);
      const parsed = parseJson(content);
      return byKey(parsed.answers ?? parsed);
    },
  },
};

export function createDecisionBackend(opts: {
  providers: (tenant: Tenant, ids: string[]) => readonly DecisionProvider[] | Promise<readonly DecisionProvider[]>;
  builtIn?: readonly DecisionProvider[];
  gateway?: Pick<ModelGatewayTransportConfig, "url" | "apiKey" | "apiKeyHeader" | "actorKey">;
  credential: (slug: string) => Promise<{ host: string; enabled: boolean; headers: Record<string, string> } | null>;
  fetch?: AddressFetch;
}): DecisionBackend {
  const endpoint = async (
    provider: DecisionProvider,
  ): Promise<{ base: string; auth: Record<string, string>; send: AddressFetch }> => {
    if (!provider.baseUrl) {
      if (!opts.gateway) throw new Error(`decision provider ${provider.id}: no model gateway is configured`);
      return { base: opts.gateway.url, auth: modelGatewayHeaders(opts.gateway, "decision"), send: opts.fetch ?? fetch };
    }
    const rec = await opts.credential(provider.credential!);
    if (!rec?.enabled)
      throw new Error(`decision provider ${provider.id}: credential ${provider.credential} is missing or disabled`);
    const url = new URL(provider.baseUrl);
    if (url.host !== rec.host)
      throw new Error(
        `decision provider ${provider.id}: credential ${provider.credential} is for ${rec.host}, not ${url.host}`,
      );
    return { base: provider.baseUrl, auth: rec.headers, send: opts.fetch ?? publicFetch };
  };
  return {
    async choose({ tenant, questions, state, model, signal }) {
      signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }),
      );
      aborted.catch(() => {});
      const provider = [
        ...(await Promise.race([opts.providers(tenant, [model.provider]), aborted])),
        ...(opts.builtIn ?? []),
      ].find((p) => p.id === model.provider);
      if (!provider) throw new Error(`decision provider ${model.provider} is not configured`);
      const { base, auth, send } = await Promise.race([endpoint(provider), aborted]);
      const keys = Object.keys(questions);
      const wire = PROTOCOLS[provider.protocol];
      const url = new URL(base);
      url.pathname = posix.join(url.pathname, wire.path);
      const body = await postJson(send, url.toString(), auth, wire.request(model.model, questions, state), signal);
      const answers = wire.answers(body);
      return Object.fromEntries(
        keys.map((k) => {
          try {
            const answer = answers(k);
            if ((answer as { type?: string } | undefined)?.type === "refusal")
              throw new Error(`decision provider refused: ${sample(answer)}`);
            return [k, normalize(choiceProbabilities(answer), questions[k]!.options, body)];
          } catch (error) {
            return [k, asError(error)];
          }
        }),
      );
    },
  };
}
