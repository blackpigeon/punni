// OllamaProvider — Phase 1 LLM backend.
// See docs/SPEC.md §10.1 and §11 for design rationale.
// Stub: full implementation (chat streaming, embeddings, retries) lands in M1/M2.

import type {
    ChatDelta,
    ChatRequest,
    EmbedRequest,
    HealthStatus,
    LLMProvider,
    ModelInfo
} from '../LLMProvider.js';

export interface OllamaConfig {
    url: string;
    requestTimeoutMs: number;
    keepAliveSec: number;
}

export class OllamaProvider implements LLMProvider {
    readonly id = 'ollama';

    // _config stored when M1 implementation lands.
    constructor(_config: OllamaConfig) {}

    async healthCheck(): Promise<HealthStatus> {
        // TODO: GET {url}/api/tags and report latency.
        return { ok: false, message: 'not implemented' };
    }

    async listChatModels(): Promise<ModelInfo[]> {
        // TODO: GET /api/tags and filter to chat-capable models.
        return [];
    }

    async listEmbeddingModels(): Promise<ModelInfo[]> {
        // TODO: GET /api/tags and filter to embedding models.
        return [];
    }

    async *chat(_req: ChatRequest): AsyncIterable<ChatDelta> {
        // TODO: POST /api/chat with stream=true, yield deltas.
        throw new Error('OllamaProvider.chat: not implemented');
    }

    async embed(_req: EmbedRequest): Promise<number[][]> {
        // TODO: POST /api/embeddings, batch inputs.
        throw new Error('OllamaProvider.embed: not implemented');
    }
}
