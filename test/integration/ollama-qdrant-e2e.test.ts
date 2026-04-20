/**
 * End-to-end integration test: Ollama embed → Qdrant upsert/search round-trip.
 *
 * Mirrors the real Indexer + Retriever flow:
 *   text chunks → OllamaProvider.embed() → QdrantStore.upsert()
 *   query text  → OllamaProvider.embed() → QdrantStore.search()
 *
 * Requires Ollama + Qdrant both running locally.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { OllamaProvider } from '../../src/providers/ollama/OllamaProvider.js';
import { QdrantStore }    from '../../src/stores/qdrant/QdrantStore.js';

const OLLAMA_URL    = process.env['OLLAMA_URL']         ?? 'http://localhost:11434';
const QDRANT_URL    = process.env['QDRANT_URL']         ?? 'http://localhost:6333';
const EMBED_MODEL   = process.env['OLLAMA_EMBED_MODEL'] ?? 'gemma:2b';
const COLLECTION    = `punni-e2e-${Date.now()}`;

const ollama = new OllamaProvider({ url: OLLAMA_URL, requestTimeoutMs: 120_000, keepAliveSec: 300 });
const qdrant = new QdrantStore({ url: QDRANT_URL, collectionPrefix: 'punni' });

// Fake code chunks to index.
const CHUNKS = [
    { id: 'e2e-1', filePath: 'src/server.ts', text: 'Express server setup with middleware and routing' },
    { id: 'e2e-2', filePath: 'src/auth.ts',   text: 'JWT authentication middleware for protected routes' },
    { id: 'e2e-3', filePath: 'src/db.ts',     text: 'PostgreSQL database connection pool configuration' },
    { id: 'e2e-4', filePath: 'src/cache.ts',  text: 'Redis cache client for session storage' },
];

describe('Ollama + Qdrant — E2E integration', () => {
    let dim: number;

    beforeAll(async () => {
        // Verify both services are alive.
        const ollamaHealth = await ollama.healthCheck();
        if (!ollamaHealth.ok) throw new Error(`Ollama not reachable: ${ollamaHealth.message}`);

        const qdrantHealth = await qdrant.healthCheck();
        if (!qdrantHealth.ok) throw new Error(`Qdrant not reachable: ${qdrantHealth.message}`);

        // Embed one string to discover dimension.
        const probe = await ollama.embed({ model: EMBED_MODEL, input: ['probe'] });
        dim = probe[0].length;
        console.log(`Embedding model: ${EMBED_MODEL}, dimension: ${dim}`);

        // Create collection with real dimension.
        await qdrant.ensureCollection({ name: COLLECTION, dimensions: dim, distance: 'Cosine' });
    });

    afterAll(async () => {
        await qdrant.dropCollection();
    });

    it('embeds chunks and upserts into Qdrant', async () => {
        const texts   = CHUNKS.map(c => c.text);
        const vectors = await ollama.embed({ model: EMBED_MODEL, input: texts });

        expect(vectors).toHaveLength(CHUNKS.length);

        const points = CHUNKS.map((c, i) => ({
            id:      c.id,
            vector:  vectors[i],
            payload: {
                filePath:  c.filePath,
                chunkHash: `hash-${i}`,
                text:      c.text,
                startLine: i * 10,
                endLine:   i * 10 + 9,
                updatedAt: Date.now(),
                size:      c.text.length,
            },
        }));

        await qdrant.upsert(points);

        const count = await qdrant.pointCount();
        expect(count).toBe(CHUNKS.length);
    });

    it('semantic search returns relevant result for auth query', async () => {
        const [queryVec] = await ollama.embed({
            model: EMBED_MODEL,
            input: ['JWT token authentication'],
        });

        const results = await qdrant.search(queryVec, 3);

        console.log('Search results:', results.map(r => `${r.payload.filePath} (${r.score.toFixed(3)})`));
        expect(results.length).toBeGreaterThan(0);

        // auth.ts should rank highly for an auth-related query.
        const topFiles = results.slice(0, 2).map(r => r.payload.filePath);
        expect(topFiles).toContain('src/auth.ts');
    });

    it('semantic search returns relevant result for database query', async () => {
        const [queryVec] = await ollama.embed({
            model: EMBED_MODEL,
            input: ['database connection PostgreSQL'],
        });

        const results = await qdrant.search(queryVec, 3);
        const topFiles = results.slice(0, 2).map(r => r.payload.filePath);

        console.log('DB search results:', results.map(r => `${r.payload.filePath} (${r.score.toFixed(3)})`));
        expect(topFiles).toContain('src/db.ts');
    });

    it('delete by filePath keeps other files intact', async () => {
        await qdrant.delete({ filePath: 'src/cache.ts' });

        const count = await qdrant.pointCount();
        expect(count).toBe(CHUNKS.length - 1);

        const [queryVec] = await ollama.embed({
            model: EMBED_MODEL,
            input: ['redis session cache'],
        });
        const results = await qdrant.search(queryVec, 5, { filePath: 'src/cache.ts' });
        expect(results.length).toBe(0);
    });
});
