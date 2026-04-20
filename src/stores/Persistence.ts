// Persistence — append-only NDJSON log for the in-memory fallback store.
// Compacts every COMPACT_EVERY mutations by rewriting the file atomically.
// See docs/SPEC.md §4.5.2.

import * as fs   from 'fs';
import * as path from 'path';
import type { Point } from './VectorStore.js';

export interface PersistenceConfig {
    /** Directory where chunks.ndjson is written (e.g. globalStorageUri/fallback/<hash>/). */
    dir: string;
}

export class Persistence {
    private readonly dir:        string;
    private readonly chunksFile: string;
    private mutations = 0;

    private static readonly COMPACT_EVERY = 500;

    constructor(config: PersistenceConfig) {
        this.dir        = config.dir;
        this.chunksFile = path.join(config.dir, 'chunks.ndjson');
    }

    /** Load all persisted points. Returns [] if the file doesn't exist. */
    load(): Point[] {
        try {
            const text = fs.readFileSync(this.chunksFile, 'utf8');
            return text
                .split('\n')
                .filter(l => l.trim().length > 0)
                .map(l => JSON.parse(l) as Point);
        } catch {
            return [];
        }
    }

    /**
     * Record an upsert.  If mutation threshold reached, compacts using
     * the full in-memory map; otherwise appends one line.
     */
    upsert(point: Point, allPoints: ReadonlyMap<string, Point>): void {
        this.mutations++;
        if (this.mutations >= Persistence.COMPACT_EVERY) {
            this.compact(allPoints);
            this.mutations = 0;
        } else {
            this.ensureDir();
            fs.appendFileSync(this.chunksFile, JSON.stringify(point) + '\n', 'utf8');
        }
    }

    /** Atomically rewrite the file from the current in-memory map. */
    compact(allPoints: ReadonlyMap<string, Point>): void {
        this.ensureDir();
        const lines = [...allPoints.values()].map(p => JSON.stringify(p)).join('\n');
        const tmp   = this.chunksFile + '.tmp';
        fs.writeFileSync(tmp, lines + '\n', 'utf8');
        fs.renameSync(tmp, this.chunksFile);
    }

    /** Remove persisted data for this collection. */
    clear(): void {
        try { fs.unlinkSync(this.chunksFile); } catch { /* ignore */ }
    }

    private ensureDir(): void {
        fs.mkdirSync(this.dir, { recursive: true });
    }
}
