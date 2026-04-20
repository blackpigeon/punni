// VectorStore interface — abstract contract for vector backends.
// Phase 1 implementations: QdrantStore, InMemoryStore (fallback).
// Phase 2 candidates: Chroma, Weaviate, pgvector, Pinecone, Milvus.
// See docs/SPEC.md §10.2.

export interface CollectionOpts {
    name: string;
    dimensions: number;
    distance: 'Cosine' | 'Euclid' | 'Dot';
}

export interface Point {
    id: string;
    vector: number[];
    payload: PointPayload;
}

export interface PointPayload {
    filePath: string;
    startLine: number;
    endLine: number;
    language?: string;
    chunkHash: string;
    updatedAt: number;
    size: number;
    text: string;
    [extra: string]: unknown;
}

export interface Filter {
    filePath?:  string;
    ids?:       string[];
    /** Optional query text for BM25 scoring in InMemoryStore. Ignored by QdrantStore. */
    queryText?: string;
}

export interface ScoredPoint extends Point {
    score: number;
}

export interface HealthStatus {
    ok: boolean;
    message?: string;
}

export interface VectorStore {
    readonly id: string;
    ensureCollection(opts: CollectionOpts): Promise<void>;
    upsert(points: Point[]): Promise<void>;
    search(vec: number[], topK: number, filter?: Filter): Promise<ScoredPoint[]>;
    delete(filter: Filter): Promise<void>;
    healthCheck(): Promise<HealthStatus>;
}
