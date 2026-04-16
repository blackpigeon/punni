// InMemoryStore — Phase 1 fallback vector backend with dense cosine + BM25 hybrid.
// Persisted to globalStorageUri for warm startup (see docs/SPEC.md §4.5.2).
// Stub: full implementation lands in milestone M2.

import type {
    CollectionOpts,
    Filter,
    HealthStatus,
    Point,
    ScoredPoint,
    VectorStore
} from '../VectorStore.js';

export interface InMemoryConfig {
    maxChunks: number;
    weights: { cosine: number; bm25: number; rg: number };
    persistenceDir?: string;
}

export class InMemoryStore implements VectorStore {
    readonly id = 'in-memory';

    // _config stored when M2 implementation lands.
    constructor(_config: InMemoryConfig) {}

    async ensureCollection(_opts: CollectionOpts): Promise<void> {
        // TODO: allocate Float32Array matrix; load persisted snapshot if any.
    }

    async upsert(_points: Point[]): Promise<void> {
        // TODO: append / replace in matrix + BM25 index; LRU evict if over cap.
        throw new Error('InMemoryStore.upsert: not implemented');
    }

    async search(_vec: number[], _topK: number, _filter?: Filter): Promise<ScoredPoint[]> {
        // TODO: hybrid cosine + BM25 (+ ripgrep overlay upstream).
        throw new Error('InMemoryStore.search: not implemented');
    }

    async delete(_filter: Filter): Promise<void> {
        // TODO: remove matching rows from matrix + BM25.
        throw new Error('InMemoryStore.delete: not implemented');
    }

    async healthCheck(): Promise<HealthStatus> {
        return { ok: true };
    }
}
