// Embedder — batched calls to LLMProvider.embed() with exponential-backoff retry.
// Breaks inputs into groups of EMBED_BATCH_SIZE before dispatching.
// See docs/SPEC.md §4.3.1.

import type { LLMProvider } from '../providers/LLMProvider.js';
import { withRetry } from '../util/retry.js';

export const EMBED_BATCH_SIZE = 16;

export class Embedder {
    constructor(
        private readonly provider: LLMProvider,
        private readonly model:    string,
    ) {}

    /**
     * Embed an arbitrary number of strings.
     * Splits into batches of EMBED_BATCH_SIZE and calls provider.embed() for each.
     * Returns vectors in the same order as the input.
     */
    async embed(inputs: string[], signal?: AbortSignal): Promise<number[][]> {
        if (inputs.length === 0) return [];

        const results: number[][] = new Array(inputs.length);

        for (let i = 0; i < inputs.length; i += EMBED_BATCH_SIZE) {
            const batch = inputs.slice(i, i + EMBED_BATCH_SIZE);
            const vecs  = await withRetry(
                () => this.provider.embed({ model: this.model, input: batch, signal }),
                { signal },
            );
            for (let j = 0; j < vecs.length; j++) {
                results[i + j] = vecs[j];
            }
        }

        return results;
    }
}
