// QdrantStore — Phase 1 vector backend via @qdrant/js-client-rest.
// See docs/SPEC.md §4.4 (Vector DB Update Strategy) for upsert/diff semantics.
// Stub: full implementation lands in milestone M3.

import type {
    CollectionOpts,
    Filter,
    HealthStatus,
    Point,
    ScoredPoint,
    VectorStore
} from '../VectorStore.js';

export interface QdrantConfig {
    url: string;
    apiKey?: string;
    collectionPrefix: string;
}

export class QdrantStore implements VectorStore {
    readonly id = 'qdrant';

    // _config stored when M3 implementation lands.
    constructor(_config: QdrantConfig) {}

    async ensureCollection(_opts: CollectionOpts): Promise<void> {
        // TODO: client.getCollections(); create if missing with correct dim + distance.
        throw new Error('QdrantStore.ensureCollection: not implemented');
    }

    async upsert(_points: Point[]): Promise<void> {
        // TODO: batched upsert with payload indexing on `filePath`.
        throw new Error('QdrantStore.upsert: not implemented');
    }

    async search(_vec: number[], _topK: number, _filter?: Filter): Promise<ScoredPoint[]> {
        // TODO: client.search with optional payload filter.
        throw new Error('QdrantStore.search: not implemented');
    }

    async delete(_filter: Filter): Promise<void> {
        // TODO: client.delete by filter (filePath) or point IDs.
        throw new Error('QdrantStore.delete: not implemented');
    }

    async healthCheck(): Promise<HealthStatus> {
        // TODO: client.getCollections() round-trip.
        return { ok: false, message: 'not implemented' };
    }
}
