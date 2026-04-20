// QdrantStore — Phase 1 vector backend via @qdrant/js-client-rest.
// See docs/SPEC.md §4.4 (Vector DB Update Strategy) for upsert/diff semantics.

import { QdrantClient } from '@qdrant/js-client-rest';
import { sha256 } from '../../util/hash.js';
import type {
    CollectionOpts,
    Filter,
    HealthStatus,
    Point,
    ScoredPoint,
    VectorStore,
} from '../VectorStore.js';

const UPSERT_BATCH  = 64;
const SCROLL_BATCH  = 500;

// ── Public types ──────────────────────────────────────────────────────────────

export interface QdrantConfig {
    url:              string;
    apiKey?:          string;
    collectionPrefix: string;
}

/** Thrown when the existing collection dim doesn't match the embedding model. */
export class DimMismatchError extends Error {
    constructor(
        public readonly existing:  number,
        public readonly requested: number,
    ) {
        super(
            `Vector dimension mismatch: collection has ${existing}D vectors but ` +
            `embedding model produces ${requested}D. Run 'Punni: Rebuild Index' to reindex.`,
        );
        this.name = 'DimMismatchError';
    }
}

export interface ManifestEntry {
    id:        string;   // original chunk id
    filePath:  string;
    chunkHash: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Convert an arbitrary chunk-id string to a pseudo-UUID for Qdrant.
 * Qdrant only accepts UUID strings or unsigned integers as point IDs.
 */
function toQdrantId(id: string): string {
    const h = sha256(id);
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;
}

// ── QdrantStore ───────────────────────────────────────────────────────────────

export class QdrantStore implements VectorStore {
    readonly id = 'qdrant';

    private readonly client: QdrantClient;
    private collectionName  = '';

    constructor(config: QdrantConfig) {
        this.client = new QdrantClient({
            url: config.url,
            ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        });
    }

    // ── VectorStore interface ─────────────────────────────────────────────────

    /**
     * Probe the collection dimension on the existing collection, or create it
     * if it doesn't exist yet.  Throws `DimMismatchError` on a dim conflict.
     */
    async ensureCollection(opts: CollectionOpts): Promise<void> {
        this.collectionName = opts.name;

        const { collections } = await this.client.getCollections();
        const exists = collections.some(c => c.name === opts.name);

        if (exists) {
            // Validate dimensions match current embedding model.
            const info = await this.client.getCollection(opts.name);
            const vectors = info.config?.params?.vectors;
            const existingDim: number | undefined =
                vectors && typeof vectors === 'object' && !Array.isArray(vectors)
                    ? (vectors as { size?: number }).size
                    : undefined;

            if (existingDim !== undefined && existingDim !== opts.dimensions) {
                throw new DimMismatchError(existingDim, opts.dimensions);
            }
            return;
        }

        // Create the collection.
        await this.client.createCollection(opts.name, {
            vectors: { size: opts.dimensions, distance: opts.distance },
        });

        // Keyword index on filePath enables fast per-file filtered searches/deletes.
        await this.client.createPayloadIndex(opts.name, {
            field_name:   'filePath',
            field_schema: 'keyword',
        });
    }

    /** Upsert in batches of 64.  Original chunk ID is stored in payload `_id`. */
    async upsert(points: Point[]): Promise<void> {
        for (let i = 0; i < points.length; i += UPSERT_BATCH) {
            const batch = points.slice(i, i + UPSERT_BATCH);
            await this.client.upsert(this.collectionName, {
                wait:   true,
                points: batch.map(p => ({
                    id:      toQdrantId(p.id),
                    vector:  p.vector,
                    payload: { ...p.payload, _id: p.id } as Record<string, unknown>,
                })),
            });
        }
    }

    /** Vector search with optional filePath filter. */
    async search(vec: number[], topK: number, filter?: Filter): Promise<ScoredPoint[]> {
        const qdrantFilter = filter?.filePath
            ? { must: [{ key: 'filePath', match: { value: filter.filePath } }] }
            : undefined;

        const results = await this.client.search(this.collectionName, {
            vector:       vec,
            limit:        topK,
            filter:       qdrantFilter,
            with_payload: true,
            with_vector:  true,
        });

        return results.map(r => {
            const payload = (r.payload ?? {}) as Record<string, unknown>;
            return {
                id:      String(payload._id ?? r.id),
                vector:  (r.vector as number[]) ?? [],
                payload: payload as Point['payload'],
                score:   r.score,
            };
        });
    }

    /** Delete by explicit IDs or by filePath filter. */
    async delete(filter: Filter): Promise<void> {
        if (filter.ids && filter.ids.length > 0) {
            await this.client.delete(this.collectionName, {
                wait:   true,
                points: filter.ids.map(toQdrantId),
            });
        } else if (filter.filePath) {
            await this.client.delete(this.collectionName, {
                wait:   true,
                filter: {
                    must: [{ key: 'filePath', match: { value: filter.filePath } }],
                },
            });
        }
    }

    async healthCheck(): Promise<HealthStatus> {
        try {
            await this.client.getCollections();
            return { ok: true };
        } catch (e) {
            return { ok: false, message: String(e) };
        }
    }

    // ── QdrantStore-specific helpers (used by Indexer) ────────────────────────

    /**
     * Scroll all points and return a lightweight manifest (no vectors).
     * Indexer calls this on startup to rebuild its in-memory file→chunk map.
     */
    async scrollManifest(): Promise<ManifestEntry[]> {
        if (!this.collectionName) return [];

        const result: ManifestEntry[] = [];
        let offset: string | number | null | undefined = undefined;

        for (;;) {
            const response = await this.client.scroll(this.collectionName, {
                limit:        SCROLL_BATCH,
                with_vector:  false,
                with_payload: true,
                ...(offset != null ? { offset: offset as string | number } : {}),
            });

            for (const p of response.points) {
                const pl = (p.payload ?? {}) as Record<string, unknown>;
                if (typeof pl.filePath === 'string' && typeof pl.chunkHash === 'string') {
                    result.push({
                        id:        String(pl._id ?? p.id),
                        filePath:  pl.filePath,
                        chunkHash: pl.chunkHash,
                    });
                }
            }

            const nextOffset = response.next_page_offset;
            if (nextOffset == null || typeof nextOffset === 'object') break;
            offset = nextOffset;
        }

        return result;
    }

    /**
     * Drop and forget the collection.
     * Indexer calls this before a full rebuild so `ensureCollection` recreates it.
     */
    async dropCollection(): Promise<void> {
        if (!this.collectionName) return;
        try {
            await this.client.deleteCollection(this.collectionName);
        } catch {
            // Ignore — already gone or never created.
        }
        this.collectionName = '';
    }

    /** Total number of indexed points (for stats UI). */
    async pointCount(): Promise<number> {
        if (!this.collectionName) return 0;
        try {
            const info = await this.client.getCollection(this.collectionName);
            return (info.points_count as number | undefined) ?? 0;
        } catch {
            return 0;
        }
    }
}
