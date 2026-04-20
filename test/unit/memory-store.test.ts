import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryStore } from '../../src/stores/memory/InMemoryStore.js';
import type { Point } from '../../src/stores/VectorStore.js';

const DIMS = 4;

function makePoint(id: string, vec: number[], filePath = 'file.ts', text = `text for ${id}`): Point {
    return {
        id,
        vector: vec,
        payload: {
            filePath,
            startLine: 0,
            endLine:   10,
            chunkHash: id,
            updatedAt: Date.now(),
            size:      text.length,
            text,
        },
    };
}

function makeStore(maxChunks = 100) {
    return new InMemoryStore({
        maxChunks,
        weights: { cosine: 1.0, bm25: 0.0, rg: 0.0 },
    });
}

async function freshStore(maxChunks = 100) {
    const s = makeStore(maxChunks);
    await s.ensureCollection({ name: 'test', dimensions: DIMS, distance: 'Cosine' });
    return s;
}

describe('InMemoryStore', () => {

    // ── healthCheck ───────────────────────────────────────────────────────────

    it('healthCheck always returns ok=true', async () => {
        const s = await freshStore();
        expect(await s.healthCheck()).toEqual({ ok: true });
    });

    // ── upsert + search ───────────────────────────────────────────────────────

    it('search on empty store returns []', async () => {
        const s = await freshStore();
        expect(await s.search([1, 0, 0, 0], 5)).toHaveLength(0);
    });

    it('upserted point is returned by search', async () => {
        const s = await freshStore();
        await s.upsert([makePoint('a', [1, 0, 0, 0])]);
        const results = await s.search([1, 0, 0, 0], 5);
        expect(results.map(r => r.id)).toContain('a');
    });

    it('most similar vector ranks first', async () => {
        const s = await freshStore();
        await s.upsert([
            makePoint('close', [1, 0, 0, 0]),
            makePoint('far',   [0, 0, 0, 1]),
        ]);
        const results = await s.search([1, 0, 0, 0], 5);
        expect(results[0].id).toBe('close');
    });

    it('topK limits results', async () => {
        const s = await freshStore();
        await s.upsert(['a','b','c','d','e'].map(id => makePoint(id, [1, 0, 0, 0])));
        const results = await s.search([1, 0, 0, 0], 3);
        expect(results.length).toBeLessThanOrEqual(3);
    });

    it('upsert replaces existing point', async () => {
        const s = await freshStore();
        await s.upsert([makePoint('a', [1, 0, 0, 0], 'old.ts', 'old text')]);
        await s.upsert([makePoint('a', [0, 1, 0, 0], 'new.ts', 'new text')]);
        expect(s.chunkCount).toBe(1);
        const results = await s.search([0, 1, 0, 0], 1);
        expect(results[0].payload.filePath).toBe('new.ts');
    });

    // ── delete ────────────────────────────────────────────────────────────────

    it('delete by filePath removes matching points', async () => {
        const s = await freshStore();
        await s.upsert([
            makePoint('a', [1, 0, 0, 0], 'foo.ts'),
            makePoint('b', [0, 1, 0, 0], 'bar.ts'),
        ]);
        await s.delete({ filePath: 'foo.ts' });
        const results = await s.search([1, 0, 0, 0], 5);
        expect(results.map(r => r.id)).not.toContain('a');
        expect(results.map(r => r.id)).toContain('b');
    });

    it('delete by ids removes only specified points', async () => {
        const s = await freshStore();
        await s.upsert([
            makePoint('a', [1, 0, 0, 0]),
            makePoint('b', [0, 1, 0, 0]),
            makePoint('c', [0, 0, 1, 0]),
        ]);
        await s.delete({ ids: ['a', 'c'] });
        expect(s.chunkCount).toBe(1);
        const results = await s.search([0, 1, 0, 0], 5);
        expect(results[0].id).toBe('b');
    });

    // ── LRU eviction ──────────────────────────────────────────────────────────

    it('evicts oldest points when maxChunks exceeded', async () => {
        const s = await freshStore(3);
        await s.upsert([
            makePoint('first',  [1, 0, 0, 0]),
            makePoint('second', [0, 1, 0, 0]),
            makePoint('third',  [0, 0, 1, 0]),
        ]);
        expect(s.chunkCount).toBe(3);

        await s.upsert([makePoint('fourth', [0, 0, 0, 1])]);
        expect(s.chunkCount).toBe(3);

        // 'first' was the oldest and should have been evicted.
        const results = await s.search([1, 0, 0, 0], 5);
        expect(results.map(r => r.id)).not.toContain('first');
    });

    // ── filePath filter ───────────────────────────────────────────────────────

    it('filePath filter narrows search results', async () => {
        const s = await freshStore();
        await s.upsert([
            makePoint('a', [1, 0, 0, 0], 'alpha.ts'),
            makePoint('b', [1, 0, 0, 0], 'beta.ts'),
        ]);
        const results = await s.search([1, 0, 0, 0], 5, { filePath: 'alpha.ts' });
        expect(results.map(r => r.id)).toContain('a');
        expect(results.map(r => r.id)).not.toContain('b');
    });

    // ── Round-trip ────────────────────────────────────────────────────────────

    it('full upsert → search → delete round-trip', async () => {
        const s = await freshStore();
        const p = makePoint('x', [0.5, 0.5, 0, 0], 'x.ts', 'round trip test');

        await s.upsert([p]);
        let results = await s.search([0.5, 0.5, 0, 0], 1);
        expect(results[0].id).toBe('x');
        expect(results[0].payload.text).toBe('round trip test');

        await s.delete({ ids: ['x'] });
        results = await s.search([0.5, 0.5, 0, 0], 1);
        expect(results).toHaveLength(0);
    });
});
