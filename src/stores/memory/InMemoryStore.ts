// InMemoryStore — Phase 1 fallback vector backend.
// Dense cosine similarity + BM25 hybrid with configurable weights.
// LRU eviction (by insert order) when maxChunks exceeded.
// Optionally persists to globalStorageUri via Persistence.
// See docs/SPEC.md §4.5.2.

import * as path from 'path';
import type {
    CollectionOpts,
    Filter,
    HealthStatus,
    Point,
    ScoredPoint,
    VectorStore,
} from '../VectorStore.js';
import { BM25Index } from '../../rag/BM25Index.js';
import { Persistence } from '../Persistence.js';

export interface InMemoryConfig {
    maxChunks:  number;
    weights:    { cosine: number; bm25: number; rg: number };
    persistenceDir?: string;
}

interface StoredPoint {
    id:          string;
    vector:      Float32Array;
    payload:     Point['payload'];
    insertOrder: number;
}

export class InMemoryStore implements VectorStore {
    readonly id = 'in-memory';

    private config:       InMemoryConfig;
    private points        = new Map<string, StoredPoint>();
    private bm25          = new BM25Index();
    private insertCounter = 0;
    private persistence?: Persistence;

    constructor(config: InMemoryConfig) {
        this.config = config;
    }

    // ── VectorStore API ───────────────────────────────────────────────────────

    async ensureCollection(opts: CollectionOpts): Promise<void> {
        if (this.config.persistenceDir) {
            const dir         = path.join(this.config.persistenceDir, opts.name);
            this.persistence  = new Persistence({ dir });

            for (const raw of this.persistence.load()) {
                this.storeRaw({
                    id:          raw.id,
                    vector:      new Float32Array(raw.vector as number[]),
                    payload:     raw.payload,
                    insertOrder: this.insertCounter++,
                });
            }
        }
    }

    async upsert(points: Point[]): Promise<void> {
        for (const p of points) {
            const stored: StoredPoint = {
                id:          p.id,
                vector:      new Float32Array(p.vector),
                payload:     p.payload,
                insertOrder: this.insertCounter++,
            };
            this.storeRaw(stored);

            if (this.persistence) {
                const snapshot = this.toPointMap();
                this.persistence.upsert(p, snapshot);
            }
        }

        this.evictIfNeeded();
    }

    async search(vec: number[], topK: number, filter?: Filter): Promise<ScoredPoint[]> {
        if (this.points.size === 0) return [];

        const query     = new Float32Array(vec);
        const w         = this.config.weights;
        const queryText = filter?.queryText ?? '';

        // Filter candidates.
        const candidates = [...this.points.values()].filter(p => matchesFilter(p, filter));
        if (candidates.length === 0) return [];

        // Cosine scores.
        const cosineMap = new Map<string, number>();
        for (const p of candidates) {
            cosineMap.set(p.id, cosineSimilarity(query, p.vector));
        }

        // BM25 scores (normalised to [0,1]).
        const bm25Map = new Map<string, number>();
        if (queryText && w.bm25 > 0) {
            const bm25Results = this.bm25.search(queryText, candidates.length);
            const maxBm25     = bm25Results[0]?.score ?? 1;
            for (const r of bm25Results) {
                bm25Map.set(r.id, r.score / (maxBm25 || 1));
            }
        }

        // Hybrid score.
        const scored = candidates.map(p => ({
            id:      p.id,
            vector:  Array.from(p.vector) as number[],
            payload: p.payload,
            score:   w.cosine * (cosineMap.get(p.id) ?? 0) +
                     w.bm25   * (bm25Map.get(p.id)   ?? 0),
        }));

        return scored.sort((a, b) => b.score - a.score).slice(0, topK);
    }

    async delete(filter: Filter): Promise<void> {
        for (const [id, p] of this.points) {
            if (matchesFilter(p, filter)) {
                this.points.delete(id);
                this.bm25.delete(id);
            }
        }
    }

    async healthCheck(): Promise<HealthStatus> {
        return { ok: true };
    }

    get chunkCount(): number { return this.points.size; }

    // ── Private ───────────────────────────────────────────────────────────────

    private storeRaw(stored: StoredPoint): void {
        if (this.points.has(stored.id)) {
            this.bm25.delete(stored.id);
        }
        this.points.set(stored.id, stored);
        this.bm25.upsert({ id: stored.id, text: stored.payload.text });
    }

    private evictIfNeeded(): void {
        while (this.points.size > this.config.maxChunks) {
            // Evict the point with the lowest insertOrder (oldest).
            let oldestId    = '';
            let oldestOrder = Infinity;
            for (const [id, p] of this.points) {
                if (p.insertOrder < oldestOrder) {
                    oldestOrder = p.insertOrder;
                    oldestId    = id;
                }
            }
            if (oldestId) {
                this.points.delete(oldestId);
                this.bm25.delete(oldestId);
            } else {
                break;
            }
        }
    }

    private toPointMap(): Map<string, Point> {
        const m = new Map<string, Point>();
        for (const [id, sp] of this.points) {
            m.set(id, { id, vector: Array.from(sp.vector), payload: sp.payload });
        }
        return m;
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function matchesFilter(p: StoredPoint, filter?: Filter): boolean {
    if (!filter) return true;
    if (filter.filePath && p.payload.filePath !== filter.filePath) return false;
    if (filter.ids      && !filter.ids.includes(p.id))            return false;
    return true;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
    let dot = 0, normA = 0, normB = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
        dot   += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
}
