/**
 * Integration tests for OllamaProvider.
 * Requires a running Ollama instance at http://localhost:11434
 * with at least one model pulled (gemma:2b or gemma:7b).
 *
 * Run with: npm run test:integration
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { OllamaProvider } from '../../src/providers/ollama/OllamaProvider.js';

const OLLAMA_URL  = process.env['OLLAMA_URL'] ?? 'http://localhost:11434';
const CHAT_MODEL  = process.env['OLLAMA_CHAT_MODEL'] ?? 'gemma:2b';
const EMBED_MODEL = process.env['OLLAMA_EMBED_MODEL'] ?? 'gemma:2b';

const provider = new OllamaProvider({
    url:              OLLAMA_URL,
    requestTimeoutMs: 120_000,
    keepAliveSec:     300,
});

describe('OllamaProvider — integration', () => {
    beforeAll(async () => {
        const health = await provider.healthCheck();
        if (!health.ok) {
            throw new Error(`Ollama is not reachable at ${OLLAMA_URL}: ${health.message}`);
        }
    });

    it('healthCheck() returns ok=true with latency', async () => {
        const result = await provider.healthCheck();
        expect(result.ok).toBe(true);
        expect(result.latencyMs).toBeGreaterThan(0);
    });

    it('listChatModels() returns at least one model', async () => {
        const models = await provider.listChatModels();
        console.log('Chat models:', models.map(m => m.id));
        expect(models.length).toBeGreaterThan(0);
    });

    it('listEmbeddingModels() returns an array (possibly empty without dedicated embed models)', async () => {
        const models = await provider.listEmbeddingModels();
        console.log('Embedding models:', models.map(m => m.id));
        expect(Array.isArray(models)).toBe(true);
    });

    it('embed() returns a non-empty vector for a single string', async () => {
        const vectors = await provider.embed({
            model: EMBED_MODEL,
            input: ['hello world'],
        });
        expect(vectors).toHaveLength(1);
        expect(vectors[0].length).toBeGreaterThan(0);
        console.log(`Embedding dimension: ${vectors[0].length}`);
    });

    it('embed() returns multiple vectors for a batch', async () => {
        const inputs = ['foo bar baz', 'TypeScript integration test', 'Qdrant vector store'];
        const vectors = await provider.embed({
            model: EMBED_MODEL,
            input: inputs,
        });
        expect(vectors).toHaveLength(inputs.length);
        for (const v of vectors) {
            expect(v.length).toBeGreaterThan(0);
        }
    });

    it('chat() streams at least one content token', async () => {
        const tokens: string[] = [];
        let finishReason: string | undefined;

        for await (const delta of provider.chat({
            model:    CHAT_MODEL,
            messages: [{ role: 'user', content: 'Reply with exactly one word: hello.' }],
        })) {
            if (delta.contentDelta) tokens.push(delta.contentDelta);
            if (delta.finishReason) finishReason = delta.finishReason;
        }

        const fullText = tokens.join('').trim();
        console.log('Chat response:', JSON.stringify(fullText));
        expect(tokens.length).toBeGreaterThan(0);
        expect(finishReason).toBe('stop');
    });
});
