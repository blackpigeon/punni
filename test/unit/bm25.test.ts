import { describe, it, expect, beforeEach } from 'vitest';
import { BM25Index } from '../../src/rag/BM25Index.js';

describe('BM25Index', () => {
    let idx: BM25Index;

    beforeEach(() => { idx = new BM25Index(); });

    // ── Basic operations ──────────────────────────────────────────────────────

    it('starts empty', () => {
        expect(idx.size).toBe(0);
        expect(idx.search('anything', 5)).toHaveLength(0);
    });

    it('search on empty index returns []', () => {
        expect(idx.search('query', 10)).toEqual([]);
    });

    it('upsert increases size', () => {
        idx.upsert({ id: 'a', text: 'hello world' });
        expect(idx.size).toBe(1);
        idx.upsert({ id: 'b', text: 'foo bar' });
        expect(idx.size).toBe(2);
    });

    it('delete decreases size', () => {
        idx.upsert({ id: 'a', text: 'hello world' });
        idx.upsert({ id: 'b', text: 'foo bar' });
        idx.delete('a');
        expect(idx.size).toBe(1);
    });

    it('delete of non-existent id is a no-op', () => {
        idx.upsert({ id: 'a', text: 'hello' });
        idx.delete('missing');
        expect(idx.size).toBe(1);
    });

    // ── Scoring ───────────────────────────────────────────────────────────────

    it('returns the matching doc when only one doc', () => {
        idx.upsert({ id: 'doc1', text: 'the quick brown fox' });
        const results = idx.search('quick fox', 5);
        expect(results).toHaveLength(1);
        expect(results[0].id).toBe('doc1');
        expect(results[0].score).toBeGreaterThan(0);
    });

    it('ranks more-relevant doc higher', () => {
        idx.upsert({ id: 'relevant',   text: 'vector embedding search retrieval similarity' });
        idx.upsert({ id: 'irrelevant', text: 'cooking recipe pasta tomato sauce' });

        const results = idx.search('embedding retrieval search', 5);
        expect(results[0].id).toBe('relevant');
    });

    it('returns at most topK results', () => {
        for (let i = 0; i < 10; i++) {
            idx.upsert({ id: `doc${i}`, text: `document ${i} contains keyword` });
        }
        const results = idx.search('keyword', 3);
        expect(results.length).toBeLessThanOrEqual(3);
    });

    it('scores are in descending order', () => {
        for (let i = 0; i < 5; i++) {
            idx.upsert({ id: `d${i}`, text: `word`.repeat(i + 1) + ' other stuff' });
        }
        const results = idx.search('word', 10);
        for (let i = 1; i < results.length; i++) {
            expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score);
        }
    });

    it('query with no matching terms returns []', () => {
        idx.upsert({ id: 'a', text: 'hello world' });
        expect(idx.search('zzzyyyxxx', 5)).toHaveLength(0);
    });

    // ── Upsert replaces ───────────────────────────────────────────────────────

    it('upserting same id replaces the document', () => {
        idx.upsert({ id: 'a', text: 'cat dog bird' });
        idx.upsert({ id: 'a', text: 'vector embedding cosine' });
        expect(idx.size).toBe(1);

        const r1 = idx.search('cat', 5);
        expect(r1).toHaveLength(0); // old text gone

        const r2 = idx.search('vector', 5);
        expect(r2[0].id).toBe('a');
    });

    // ── IDF behavior ──────────────────────────────────────────────────────────

    it('rare terms score higher than common terms', () => {
        // 'common' appears in all 5 docs; 'rare' only in one
        for (let i = 0; i < 5; i++) {
            idx.upsert({ id: `d${i}`, text: `common term doc${i}` });
        }
        idx.upsert({ id: 'special', text: 'common rare unique' });

        const common = idx.search('common', 10);
        const rare   = idx.search('rare',   10);

        // 'rare' should yield a higher score for the doc that has it
        expect(rare[0]?.score ?? 0).toBeGreaterThan(common[0]?.score ?? 0);
    });

    // ── Edge cases ────────────────────────────────────────────────────────────

    it('handles very short documents', () => {
        idx.upsert({ id: 'a', text: 'hi' });
        idx.upsert({ id: 'b', text: 'hello world this is a longer piece of text' });
        const results = idx.search('hi hello', 5);
        expect(results.length).toBeGreaterThan(0);
    });

    it('empty query returns []', () => {
        idx.upsert({ id: 'a', text: 'some content' });
        expect(idx.search('', 5)).toHaveLength(0);
    });

    it('single-character tokens are ignored (tokenizer requires len >= 2)', () => {
        idx.upsert({ id: 'a', text: 'a b c d' });
        expect(idx.search('a', 5)).toHaveLength(0);
    });
});
