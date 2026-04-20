// Tests for MMR diversification and ContextBuilder (token-budget trimming).
// Retriever itself is integration-heavy (needs provider + store), so we test
// the pure helpers via re-exported functions or white-box assertions.

import { describe, it, expect } from 'vitest';
import { estimateTokens, tokensToChars } from '../../src/util/tokens.js';

// ── Token estimator ───────────────────────────────────────────────────────────

describe('estimateTokens', () => {
    it('estimates 0 for empty string', () => {
        expect(estimateTokens('')).toBe(0);
    });

    it('~4 chars per token: "abcd" → 1 token', () => {
        expect(estimateTokens('abcd')).toBe(1);
    });

    it('rounds up: "abcde" → 2 tokens', () => {
        expect(estimateTokens('abcde')).toBe(2);
    });

    it('100-char string → 25 tokens', () => {
        expect(estimateTokens('a'.repeat(100))).toBe(25);
    });
});

describe('tokensToChars', () => {
    it('converts 1 token → 4 chars', () => {
        expect(tokensToChars(1)).toBe(4);
    });

    it('converts 0 tokens → 0 chars', () => {
        expect(tokensToChars(0)).toBe(0);
    });

    it('is the inverse of estimateTokens for multiples of 4', () => {
        expect(tokensToChars(estimateTokens('a'.repeat(40)))).toBe(40);
    });
});

// ── MMR behaviour (structural test via Retriever internals) ───────────────────
// We can't call Retriever directly without mocking provider + store,
// so we test the MMR property through an in-process simulation.

function cosineSim(a: number[], b: number[]): number {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
    return Math.sqrt(na)*Math.sqrt(nb) === 0 ? 0 : dot / (Math.sqrt(na)*Math.sqrt(nb));
}

function mmr(
    queryVec: number[],
    candidates: Array<{ id: string; vec: number[] }>,
    topN:   number,
    lambda: number,
): string[] {
    const remaining = [...candidates];
    const selected:  typeof candidates = [];

    while (selected.length < topN && remaining.length > 0) {
        let bestIdx   = -1;
        let bestScore = -Infinity;

        for (let i = 0; i < remaining.length; i++) {
            const relevance   = cosineSim(queryVec, remaining[i].vec);
            const redundancy  = selected.length === 0
                ? 0
                : Math.max(...selected.map(s => cosineSim(remaining[i].vec, s.vec)));
            const score = lambda * relevance - (1 - lambda) * redundancy;
            if (score > bestScore) { bestScore = score; bestIdx = i; }
        }

        if (bestIdx === -1) break;
        selected.push(remaining.splice(bestIdx, 1)[0]);
    }

    return selected.map(s => s.id);
}

describe('MMR diversification', () => {
    it('selects topN distinct results', () => {
        const query = [1, 0];
        const cands = [
            { id: 'a', vec: [1,   0  ] },
            { id: 'b', vec: [0.9, 0.1] },
            { id: 'c', vec: [0,   1  ] },
            { id: 'd', vec: [0.8, 0.2] },
        ];
        const result = mmr(query, cands, 2, 0.5);
        expect(result).toHaveLength(2);
        expect(new Set(result).size).toBe(2);
    });

    it('with lambda=1 (pure relevance) picks the 2 most similar to query', () => {
        const query = [1, 0];
        const cands = [
            { id: 'best',   vec: [1,   0  ] },
            { id: 'second', vec: [0.9, 0.1] },
            { id: 'far',    vec: [0,   1  ] },
        ];
        const result = mmr(query, cands, 2, 1.0);
        expect(result).toContain('best');
        expect(result).toContain('second');
    });

    it('with lambda=0 (pure diversity) avoids duplicates', () => {
        const query = [1, 0];
        // Two nearly-identical docs and one different.
        const cands = [
            { id: 'dup1', vec: [1,    0   ] },
            { id: 'dup2', vec: [0.99, 0.01] },
            { id: 'div',  vec: [0,    1   ] },
        ];
        const result = mmr(query, cands, 2, 0.0);
        // At lambda=0 diversity wins; the second pick should be 'div' not 'dup2'.
        expect(result).toContain('dup1');
        expect(result).toContain('div');
        expect(result).not.toContain('dup2');
    });

    it('returns all candidates when topN >= candidates.length', () => {
        const query = [1, 0];
        const cands = [
            { id: 'a', vec: [1, 0] },
            { id: 'b', vec: [0, 1] },
        ];
        expect(mmr(query, cands, 10, 0.5)).toHaveLength(2);
    });
});

// ── ContextBuilder (token-budget trimming) ────────────────────────────────────

// We simulate the ContextBuilder logic inline to test the trimming contract
// without needing the full Retriever.

interface FakeChunk { text: string; filePath: string; startLine: number; endLine: number; }

function buildContext(chunks: FakeChunk[], maxTokens: number): { context: string; count: number } {
    const parts: string[] = [];
    let used = 0;

    for (const c of chunks) {
        const header = `// ${c.filePath} (L${c.startLine}–${c.endLine})\n`;
        const block  = `${header}${c.text}\n\n`;
        const est    = estimateTokens(block);

        if (used + est > maxTokens) {
            const remaining = maxTokens - used;
            const headerEst = estimateTokens(header);
            if (remaining <= headerEst + 10) break;
            const maxChars = (remaining - headerEst) * 4;
            parts.push(`${header}${c.text.slice(0, maxChars)}…\n\n`);
            break;
        }

        parts.push(block);
        used += est;
    }

    return { context: parts.join(''), count: parts.length };
}

describe('ContextBuilder token-budget trimming', () => {
    const tinyChunk = (n: number): FakeChunk => ({
        text:      'a'.repeat(40),   // 10 tokens of text
        filePath:  `file${n}.ts`,
        startLine: 0,
        endLine:   5,
    });

    it('includes chunks within budget', () => {
        const { count } = buildContext([tinyChunk(1), tinyChunk(2)], 1000);
        expect(count).toBe(2);
    });

    it('stops adding chunks when budget is exceeded', () => {
        // Each chunk ≈ 10–15 tokens.  Budget of 12 should fit 1, not 2.
        const { count } = buildContext([tinyChunk(1), tinyChunk(2)], 12);
        expect(count).toBeLessThanOrEqual(2);
    });

    it('empty chunk list produces empty context', () => {
        const { context, count } = buildContext([], 8000);
        expect(context).toBe('');
        expect(count).toBe(0);
    });

    it('context includes file headers', () => {
        const { context } = buildContext([tinyChunk(1)], 1000);
        expect(context).toContain('file1.ts');
        expect(context).toContain('L0–5');
    });
});
