/**
 * Integration tests for QdrantStore.
 * Requires a running Qdrant instance at http://localhost:6333.
 *
 * Covers M3 acceptance criteria from tasks/implementation.md:
 *  - ensureCollection → upsert → search → delete round-trip
 *  - DimMismatchError on collection dimension conflict
 *
 * Run with: npm run test:integration
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { QdrantStore, DimMismatchError } from '../../src/stores/qdrant/QdrantStore.js';
import type { Point } from '../../src/stores/VectorStore.js';

const QDRANT_URL        = process.env['QDRANT_URL'] ?? 'http://localhost:6333';
const TEST_COLLECTION   = `punni-integration-test-${Date.now()}`;
const DIM               = 8;  // Tiny synthetic dimension for fast tests.

function makeVec(seed: number, dim = DIM): number[] {
    // Deterministic unit-ish vector from a seed.
    const v = Array.from({ length: dim }, (_, i) => Math.sin(seed + i));
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map(x => x / norm);
}

function makePoint(id: string, seed: number, filePath: string): Point {
    return {
        id,
        vector:  makeVec(seed),
        payload: {
            filePath,
            chunkHash: `hash-${seed}`,
            text:      `chunk text ${seed}`,
            startLine: seed * 10,
            endLine:   seed * 10 + 9,
            updatedAt: Date.now(),
            size:      100,
        },
    };
}

let store: QdrantStore;

describe('QdrantStore — integration', () => {
    beforeAll(async () => {
        store = new QdrantStore({
            url:              QDRANT_URL,
            collectionPrefix: 'punni',
        });

        const health = await store.healthCheck();
        if (!health.ok) {
            throw new Error(`Qdrant is not reachable at ${QDRANT_URL}: ${health.message}`);
        }

        await store.ensureCollection({
            name:       TEST_COLLECTION,
            dimensions: DIM,
            distance:   'Cosine',
        });
    });

    afterAll(async () => {
        // Clean up — drop the test collection.
        await store.dropCollection();
    });

    // ── Basic round-trip ────────────────────────────────────────────────────

    it('healthCheck() returns ok=true', async () => {
        const result = await store.healthCheck();
        expect(result.ok).toBe(true);
    });

    it('upsert() + pointCount() reflects inserted points', async () => {
        const points = [
            makePoint('chunk-1', 1, 'src/foo.ts'),
            makePoint('chunk-2', 2, 'src/foo.ts'),
            makePoint('chunk-3', 3, 'src/bar.ts'),
        ];
        await store.upsert(points);

        const count = await store.pointCount();
        expect(count).toBe(3);
    });

    it('search() returns ranked results', async () => {
        const query   = makeVec(1); // closest to chunk-1
        const results = await store.search(query, 3);

        expect(results.length).toBeGreaterThan(0);
        // The first result should be chunk-1 (identical vector → score ≈ 1).
        expect(results[0].id).toBe('chunk-1');
        expect(results[0].score).toBeCloseTo(1, 2);
    });

    it('search() with filePath filter returns only matching file chunks', async () => {
        const query   = makeVec(1);
        const results = await store.search(query, 10, { filePath: 'src/bar.ts' });

        expect(results.length).toBe(1);
        expect(results[0].payload.filePath).toBe('src/bar.ts');
    });

    // ── Simulate: create → modify → delete file (M3 integration test) ──────

    it('create → modify → delete file reflected in Qdrant', async () => {
        const file = 'src/lifecycle.ts';

        // 1. Create: index 2 chunks for the file.
        await store.upsert([
            makePoint('lc-1', 10, file),
            makePoint('lc-2', 11, file),
        ]);
        let results = await store.search(makeVec(10), 10, { filePath: file });
        expect(results.length).toBe(2);

        // 2. Modify: re-embed (upsert replaces existing point by id).
        await store.upsert([makePoint('lc-1', 99, file)]);   // chunk-1 updated
        results = await store.search(makeVec(10), 10, { filePath: file });
        expect(results.length).toBe(2);  // count unchanged

        // 3. Delete file: remove all chunks for this filePath.
        await store.delete({ filePath: file });
        results = await store.search(makeVec(10), 10, { filePath: file });
        expect(results.length).toBe(0);
    });

    // ── Rename = delete old path + upsert new path (M3 integration test) ───

    it('rename file: old path gone, new path searchable', async () => {
        const oldPath = 'src/old-name.ts';
        const newPath = 'src/new-name.ts';

        // Index under old name.
        await store.upsert([makePoint('rename-1', 20, oldPath)]);

        // Rename: delete old, upsert new.
        await store.delete({ filePath: oldPath });
        await store.upsert([makePoint('rename-1-new', 20, newPath)]);

        const oldResults = await store.search(makeVec(20), 5, { filePath: oldPath });
        const newResults = await store.search(makeVec(20), 5, { filePath: newPath });

        expect(oldResults.length).toBe(0);
        expect(newResults.length).toBe(1);
        expect(newResults[0].payload.filePath).toBe(newPath);
    });

    // ── delete by ids ───────────────────────────────────────────────────────

    it('delete by ids removes specific points', async () => {
        // chunk-2 and chunk-3 were inserted in the round-trip test above.
        await store.delete({ ids: ['chunk-2', 'chunk-3'] });
        const results = await store.search(makeVec(2), 5);
        const ids     = results.map(r => r.id);
        expect(ids).not.toContain('chunk-2');
        expect(ids).not.toContain('chunk-3');
    });

    // ── scrollManifest() ────────────────────────────────────────────────────

    it('scrollManifest() lists all remaining points', async () => {
        const manifest = await store.scrollManifest();
        console.log('Manifest entries:', manifest.length, manifest.map(e => e.filePath));
        // rename-1-new + chunk-1 should remain.
        expect(manifest.length).toBeGreaterThan(0);
        const filePaths = manifest.map(e => e.filePath);
        expect(filePaths).toContain('src/new-name.ts');
    });

    // ── Dim mismatch detection (M3 integration test) ────────────────────────

    it('ensureCollection() throws DimMismatchError when dim changes', async () => {
        await expect(
            store.ensureCollection({
                name:       TEST_COLLECTION,
                dimensions: DIM + 1,   // intentional mismatch
                distance:   'Cosine',
            }),
        ).rejects.toThrow(DimMismatchError);
    });
});
