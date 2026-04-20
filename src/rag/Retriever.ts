// Retriever — vector top-K → MMR diversification → ContextBuilder.
// Orchestrates embedding the query, searching the store, and trimming to budget.
// See docs/SPEC.md §4.3.3.

import type { VectorStore, ScoredPoint } from '../stores/VectorStore.js';
import type { Embedder } from './Embedder.js';
import { estimateTokens } from '../util/tokens.js';

export interface RetrieveOpts {
    query:             string;
    topK?:             number;    // initial candidates (default 12)
    topN?:             number;    // after MMR           (default 6)
    mmrLambda?:        number;    // 0 = diversity, 1 = relevance (default 0.5)
    maxContextTokens?: number;    // char budget         (default 8000 tokens)
    filePath?:         string;    // optional narrow filter
    signal?:           AbortSignal;
}

export interface Citation {
    filePath:  string;
    startLine: number;
    endLine:   number;
    label:     string;
}

export interface RetrieveResult {
    context:   string;
    citations: Citation[];
}

export class Retriever {
    constructor(
        private readonly store:    VectorStore,
        private readonly embedder: Embedder,
    ) {}

    async retrieve(opts: RetrieveOpts): Promise<RetrieveResult> {
        const topK       = opts.topK             ?? 12;
        const topN       = opts.topN             ?? 6;
        const lambda     = opts.mmrLambda        ?? 0.5;
        const maxTokens  = opts.maxContextTokens ?? 8000;

        // 1. Embed the query.
        const vecs = await this.embedder.embed([opts.query], opts.signal);
        const queryVec = vecs[0];
        if (!queryVec || queryVec.length === 0) return empty();

        // 2. Vector (+ BM25) search.
        const raw = await this.store.search(queryVec, topK, {
            filePath:  opts.filePath,
            queryText: opts.query,
        });

        if (raw.length === 0) return empty();

        // 3. MMR diversification.
        const selected = mmr(queryVec, raw, topN, lambda);

        // 4. Trim to token budget and format context.
        return buildContext(selected, maxTokens);
    }
}

// ── MMR ───────────────────────────────────────────────────────────────────────

function mmr(
    queryVec:   number[],
    candidates: ScoredPoint[],
    topN:       number,
    lambda:     number,
): ScoredPoint[] {
    if (candidates.length <= topN) return candidates;

    const selected:  ScoredPoint[] = [];
    const remaining: ScoredPoint[] = [...candidates];

    while (selected.length < topN && remaining.length > 0) {
        let bestIdx   = -1;
        let bestScore = -Infinity;

        for (let i = 0; i < remaining.length; i++) {
            const cand      = remaining[i];
            const relevance = cosineSim(queryVec, cand.vector);

            let maxRedundancy = 0;
            for (const sel of selected) {
                const sim = cosineSim(cand.vector, sel.vector);
                if (sim > maxRedundancy) maxRedundancy = sim;
            }

            const score = lambda * relevance - (1 - lambda) * maxRedundancy;
            if (score > bestScore) { bestScore = score; bestIdx = i; }
        }

        if (bestIdx === -1) break;
        selected.push(remaining.splice(bestIdx, 1)[0]);
    }

    return selected;
}

function cosineSim(a: number[], b: number[]): number {
    let dot = 0, normA = 0, normB = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
        dot   += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
}

// ── ContextBuilder ────────────────────────────────────────────────────────────

function buildContext(chunks: ScoredPoint[], maxTokens: number): RetrieveResult {
    const citations: Citation[] = [];
    const parts:     string[]   = [];
    let usedTokens = 0;

    for (const chunk of chunks) {
        const p      = chunk.payload;
        const header = `// ${p.filePath} (L${p.startLine}–${p.endLine})\n`;
        const block  = `${header}${p.text}\n\n`;
        const est    = estimateTokens(block);

        if (usedTokens + est > maxTokens) {
            // Try to fit a truncated version.
            const remaining = maxTokens - usedTokens;
            const headerEst = estimateTokens(header);
            if (remaining <= headerEst + 10) break;

            const maxChars = (remaining - headerEst) * 4;
            parts.push(`${header}${p.text.slice(0, maxChars)}…\n\n`);
            citations.push(makeCitation(p));
            break;
        }

        parts.push(block);
        citations.push(makeCitation(p));
        usedTokens += est;
    }

    return { context: parts.join(''), citations };
}

function makeCitation(p: ScoredPoint['payload']): Citation {
    return {
        filePath:  p.filePath,
        startLine: p.startLine,
        endLine:   p.endLine,
        label:     `${p.filePath}:${p.startLine}–${p.endLine}`,
    };
}

function empty(): RetrieveResult {
    return { context: '', citations: [] };
}
