// Token estimation via ~4 chars/token heuristic (GPT-style BPE average).
// See docs/SPEC.md §4.3.2.

const CHARS_PER_TOKEN = 4;

/** Estimate the number of tokens in a string. */
export function estimateTokens(text: string): number {
    return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Convert a token budget to an approximate character limit. */
export function tokensToChars(tokens: number): number {
    return tokens * CHARS_PER_TOKEN;
}
