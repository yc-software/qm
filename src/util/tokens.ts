import { getTokenizer } from "@anthropic-ai/tokenizer";

let tokenizer: ReturnType<typeof getTokenizer> | undefined;

export const CHARS_PER_TOKEN = 4;
const CHUNK_CHARS = 4_000;
const SAMPLE_CAP_CHARS = 64_000;

export function countTokensUntilOverBudget(text: string, budget: number): number {
  tokenizer ??= getTokenizer();
  let n = 0;
  for (let i = 0; i < text.length && n <= budget; i += CHUNK_CHARS) {
    n += tokenizer.encode(text.slice(i, i + CHUNK_CHARS).normalize("NFKC"), "all").length;
  }
  return n;
}

export function countTokens(text: string): number {
  const sample = text.length > SAMPLE_CAP_CHARS ? text.slice(0, SAMPLE_CAP_CHARS) : text;
  const n = countTokensUntilOverBudget(sample, Infinity);
  return sample.length === text.length ? n : Math.ceil((n * text.length) / sample.length);
}
