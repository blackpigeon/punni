// Indexer — file-watcher driven incremental indexer with content-hash diff upserts.
// See docs/SPEC.md §4.4.
//
// Responsibilities:
//   • Watch workspace for create/change/delete/rename events
//   • Debounce per-file (default 500 ms)
//   • Limit concurrent embedding jobs (default 4)
//   • Diff new chunks against existing Qdrant payloads: skip unchanged, re-embed changed, delete removed
//   • Rebuild (drop + recreate) on explicit command
//   • Pause on Ollama down; resume on recovery
//   • Event queue cap 10 000; flag "full reindex required" if overflowed

import * as vscode from 'vscode';
import * as fs     from 'fs';
import * as path   from 'path';
import chokidar, { type FSWatcher } from 'chokidar';

import { chunkFile }      from './Chunker.js';
import { Embedder }       from './Embedder.js';
import { sha256 }         from '../util/hash.js';
import { IgnoreFilter }   from '../util/ignore.js';
import { QdrantStore }    from '../stores/qdrant/QdrantStore.js';
import type { VectorStore, CollectionOpts, Point } from '../stores/VectorStore.js';
import type { Channels }  from '../logging/channels.js';
import type { ChunkOpts } from './Chunker.js';

// ── Public types ──────────────────────────────────────────────────────────────

export interface IndexerConfig {
    store:         VectorStore;
    embedder:      Embedder;
    channels:      Channels;
    workspaceRoot: string;
    collectionOpts: CollectionOpts;
    ignoreFilter:  IgnoreFilter;
    chunkOpts:     ChunkOpts;
    debounceMs:    number;
    maxConcurrency: number;
    onProgress:    (status: IndexerStatus) => void;
}

export type IndexerStatus =
    | { state: 'idle';     chunks: number }
    | { state: 'indexing'; done: number; total: number }
    | { state: 'paused';   reason: string; chunks: number }
    | { state: 'error';    message: string };

// ── Internal types ────────────────────────────────────────────────────────────

type EventKind = 'create' | 'change' | 'delete';

interface FileEvent {
    kind:        EventKind;
    absolutePath: string;
}

const MAX_QUEUE   = 10_000;
const LARGE_REPO  = 10_000;      // threshold for switching to chokidar
const HEALTH_POLL = 15_000;      // ms between health checks while paused

// ── Semaphore ─────────────────────────────────────────────────────────────────

class Semaphore {
    private permits: number;
    private readonly queue: Array<() => void> = [];

    constructor(n: number) { this.permits = n; }

    acquire(): Promise<void> {
        if (this.permits > 0) { this.permits--; return Promise.resolve(); }
        return new Promise(resolve => this.queue.push(resolve));
    }

    release(): void {
        const next = this.queue.shift();
        if (next) { next(); } else { this.permits++; }
    }
}

// ── Indexer ───────────────────────────────────────────────────────────────────

export class Indexer {
    private vscodeWatcher: vscode.FileSystemWatcher | undefined;
    private chokidarWatcher: FSWatcher | undefined;

    /** Per-file debounce timers. */
    private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /** Pending events waiting to be processed. */
    private readonly eventQueue: FileEvent[] = [];
    private queueOverflow = false;

    /** In-memory manifest: filePath → (chunkId → chunkHash). */
    private readonly manifest = new Map<string, Map<string, string>>();

    /** Total chunks across all indexed files. */
    private chunkCount = 0;

    private readonly sem: Semaphore;
    private paused     = false;
    private stopping   = false;
    private draining   = false;
    private healthTimer: ReturnType<typeof setTimeout> | undefined;

    // Progress bookkeeping (for 'indexing' state).
    private indexDone  = 0;
    private indexTotal = 0;

    constructor(private readonly cfg: IndexerConfig) {
        this.sem = new Semaphore(cfg.maxConcurrency);
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    /** Start the indexer: ensure collection, populate manifest, start watcher, initial scan. */
    async start(): Promise<void> {
        this.stopping = false;

        // Probe dimension if not set (first startup with a new embedding model).
        if (this.cfg.collectionOpts.dimensions === 0) {
            const vecs = await this.cfg.embedder.embed(['dim probe']);
            this.cfg.collectionOpts.dimensions = vecs[0]?.length ?? 0;
            if (this.cfg.collectionOpts.dimensions === 0) {
                throw new Error('Could not determine embedding dimension — is Ollama running?');
            }
        }

        // Ensure collection exists (may throw DimMismatchError).
        await this.cfg.store.ensureCollection(this.cfg.collectionOpts);

        // If Qdrant, populate manifest from existing data.
        if (this.cfg.store instanceof QdrantStore) {
            const entries = await this.cfg.store.scrollManifest();
            for (const e of entries) {
                if (!this.manifest.has(e.filePath)) {
                    this.manifest.set(e.filePath, new Map());
                }
                this.manifest.get(e.filePath)!.set(e.id, e.chunkHash);
            }
            this.chunkCount = entries.length;
        }

        // Discover workspace files and choose watcher strategy.
        const allFiles = await this.discoverFiles();
        const useChokidar = allFiles.length >= LARGE_REPO;

        if (useChokidar) {
            this.cfg.channels.indexing.info(
                `Large workspace (${allFiles.length} files) — using chokidar watcher.`,
            );
            this.startChokidar();
        } else {
            this.startVscodeWatcher();
        }

        // Initial catch-up scan.
        await this.catchUpScan(allFiles);
    }

    /** Full rebuild: drop collection, clear manifest, reindex everything. */
    async rebuild(): Promise<void> {
        this.cfg.channels.indexing.info('Rebuild Index triggered — dropping existing collection.');
        this.stopWatchers();
        this.debounceTimers.forEach(t => clearTimeout(t));
        this.debounceTimers.clear();
        this.eventQueue.length = 0;
        this.manifest.clear();
        this.chunkCount = 0;

        if (this.cfg.store instanceof QdrantStore) {
            await this.cfg.store.dropCollection();
        }

        await this.start();
    }

    /** Stop watching and cancel pending work. */
    stop(): void {
        this.stopping = true;
        this.stopWatchers();
        this.debounceTimers.forEach(t => clearTimeout(t));
        this.debounceTimers.clear();
        if (this.healthTimer) clearTimeout(this.healthTimer);
        this.emitProgress();
    }

    // ── Watcher setup ─────────────────────────────────────────────────────────

    private startVscodeWatcher(): void {
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!folder) return;

        const pattern = new vscode.RelativePattern(folder, '**/*');
        this.vscodeWatcher = vscode.workspace.createFileSystemWatcher(pattern);

        this.vscodeWatcher.onDidCreate(uri => this.scheduleEvent('create', uri.fsPath));
        this.vscodeWatcher.onDidChange(uri => this.scheduleEvent('change', uri.fsPath));
        this.vscodeWatcher.onDidDelete(uri => this.scheduleEvent('delete', uri.fsPath));
    }

    private startChokidar(): void {
        this.chokidarWatcher = chokidar.watch(this.cfg.workspaceRoot, {
            persistent:         true,
            ignoreInitial:      true,
            usePolling:         false,
            awaitWriteFinish:   { stabilityThreshold: 300, pollInterval: 100 },
        });

        this.chokidarWatcher
            .on('add',    (p: string) => this.scheduleEvent('create', p))
            .on('change', (p: string) => this.scheduleEvent('change', p))
            .on('unlink', (p: string) => this.scheduleEvent('delete', p));
    }

    private stopWatchers(): void {
        this.vscodeWatcher?.dispose();
        this.vscodeWatcher = undefined;
        void this.chokidarWatcher?.close();
        this.chokidarWatcher = undefined;
    }

    // ── Initial scan ──────────────────────────────────────────────────────────

    private async discoverFiles(): Promise<string[]> {
        const uris = await vscode.workspace.findFiles('**/*', this.buildFindFilesExclude());
        return uris.map(u => u.fsPath);
    }

    private buildFindFilesExclude(): string {
        return '{node_modules,out,dist,build,.git,.cache,.next,.nuxt,__pycache__,.venv,venv}/**';
    }

    /**
     * Compare discovered files against the manifest.
     *   - Files on disk but not in manifest → index
     *   - Files on disk with mtime > updatedAt in manifest → re-index (content may differ)
     *   - Files in manifest but not on disk → delete their chunks
     */
    private async catchUpScan(allFiles: string[]): Promise<void> {
        const diskSet = new Set(allFiles);

        // Queue deletions for files that disappeared from disk.
        for (const [fp] of this.manifest) {
            if (!diskSet.has(fp)) {
                this.eventQueue.push({ kind: 'delete', absolutePath: fp });
            }
        }

        // Queue indexing for new or potentially stale files.
        const toIndex: string[] = [];
        for (const fp of allFiles) {
            if (this.isIgnored(fp)) continue;
            const existing = this.manifest.get(fp);
            if (!existing) {
                toIndex.push(fp);
            } else {
                // Re-index if file modified after last indexed time.
                try {
                    const stat = fs.statSync(fp);
                    const mtime = stat.mtimeMs;
                    // updatedAt stored in payload; use the most recent one.
                    let latestUpdatedAt = 0;
                    // We don't have updatedAt in the manifest directly, so compare mtime
                    // against a known index time.  Simplest: compare chunk count.
                    // For M3 we do a hash-based diff per file when processing, so queue all.
                    // Only skip if we know no modification happened (mtime trick is tricky).
                    // Conservative: re-queue all non-new files on startup is safe.
                    latestUpdatedAt = mtime; // satisfy TS; diff check happens inside processFile
                    if (latestUpdatedAt) toIndex.push(fp);
                } catch {
                    toIndex.push(fp);
                }
            }
        }

        this.indexDone  = 0;
        this.indexTotal = toIndex.length + this.eventQueue.length;
        this.emitProgress();

        // Process queued deletions first.
        while (this.eventQueue.length > 0) {
            const ev = this.eventQueue.shift()!;
            await this.sem.acquire();
            this.handleEvent(ev).finally(() => { this.sem.release(); this.bump(); });
        }

        // Process files to index.
        const promises: Promise<void>[] = [];
        for (const fp of toIndex) {
            if (this.stopping) break;
            await this.sem.acquire();
            promises.push(
                this.processFile(fp).finally(() => { this.sem.release(); this.bump(); }),
            );
        }
        await Promise.allSettled(promises);

        this.emitProgress();

        // Start draining any events that arrived during the scan.
        this.draining = false;
        void this.drainQueue();
    }

    // ── Event scheduling & queue ──────────────────────────────────────────────

    private scheduleEvent(kind: EventKind, absolutePath: string): void {
        if (this.isIgnored(absolutePath)) return;

        // Clear any existing debounce timer for this file.
        const existing = this.debounceTimers.get(absolutePath);
        if (existing) clearTimeout(existing);

        const timer = setTimeout(() => {
            this.debounceTimers.delete(absolutePath);
            this.enqueue({ kind, absolutePath });
        }, this.cfg.debounceMs);

        this.debounceTimers.set(absolutePath, timer);
    }

    private enqueue(event: FileEvent): void {
        if (this.eventQueue.length >= MAX_QUEUE) {
            if (!this.queueOverflow) {
                this.queueOverflow = true;
                this.cfg.channels.indexing.warn(
                    'Event queue full (10 000). Some changes will be missed — run Rebuild Index.',
                );
                void vscode.window.showWarningMessage(
                    'Punni: index event queue is full. Run "Punni: Rebuild Index" to catch up.',
                );
            }
            return;
        }

        this.eventQueue.push(event);
        void this.drainQueue();
    }

    private async drainQueue(): Promise<void> {
        if (this.draining || this.paused || this.stopping) return;
        this.draining = true;

        while (this.eventQueue.length > 0 && !this.paused && !this.stopping) {
            const ev = this.eventQueue.shift()!;
            await this.sem.acquire();
            void this.handleEvent(ev).finally(() => {
                this.sem.release();
                this.bump();
            });
        }

        this.draining = false;
        this.emitProgress();
    }

    // ── Event handlers ────────────────────────────────────────────────────────

    private async handleEvent(ev: FileEvent): Promise<void> {
        try {
            switch (ev.kind) {
                case 'create':
                case 'change':
                    await this.processFile(ev.absolutePath);
                    break;
                case 'delete':
                    await this.deleteFile(ev.absolutePath);
                    break;
            }
        } catch (e) {
            this.cfg.channels.indexing.error(`Error handling ${ev.kind} ${ev.absolutePath}: ${e}`);
        }
    }

    /** Index a single file: chunk → diff → embed new/changed → delete removed. */
    private async processFile(absolutePath: string): Promise<void> {
        if (this.isIgnored(absolutePath)) return;

        let content: string;
        try {
            content = fs.readFileSync(absolutePath, 'utf8');
        } catch {
            // File unreadable or deleted between event and processing.
            return;
        }

        const relPath = path.relative(this.cfg.workspaceRoot, absolutePath)
            .replace(/\\/g, '/');

        const newChunks = chunkFile(content, relPath, this.cfg.chunkOpts);
        if (newChunks.length === 0 && !this.manifest.has(relPath)) return;

        // Build hash map for new chunks.
        const newMap = new Map<string, string>(
            newChunks.map(c => [c.id, sha256(c.text)]),
        );

        // Compare against existing manifest entry.
        const existingMap = this.manifest.get(relPath) ?? new Map<string, string>();

        const toDelete: string[] = [];
        const toEmbed: typeof newChunks = [];

        for (const [id] of existingMap) {
            if (!newMap.has(id)) toDelete.push(id);
        }

        for (const chunk of newChunks) {
            const newHash = newMap.get(chunk.id)!;
            if (existingMap.get(chunk.id) !== newHash) {
                toEmbed.push(chunk);
            }
        }

        // Delete removed/changed chunks.
        if (toDelete.length > 0) {
            await this.cfg.store.delete({ ids: toDelete });
        }

        // Embed and upsert new/changed chunks.
        if (toEmbed.length > 0) {
            let vectors: number[][];
            try {
                vectors = await this.cfg.embedder.embed(
                    toEmbed.map(c => c.text),
                );
            } catch (e) {
                this.cfg.channels.indexing.warn(
                    `Embedding failed for ${relPath}: ${e}. Pausing indexer.`,
                );
                this.enterPause(String(e));
                // Re-enqueue so the file is retried on resume.
                this.enqueue({ kind: 'change', absolutePath });
                return;
            }

            const now = Date.now();
            const points: Point[] = toEmbed.map((chunk, i) => ({
                id:     chunk.id,
                vector: vectors[i],
                payload: {
                    filePath:  relPath,
                    startLine: chunk.startLine,
                    endLine:   chunk.endLine,
                    language:  chunk.language,
                    chunkHash: newMap.get(chunk.id)!,
                    updatedAt: now,
                    size:      chunk.text.length,
                    text:      chunk.text,
                },
            }));

            await this.cfg.store.upsert(points);
        }

        // Update manifest.
        this.manifest.set(relPath, newMap);
        this.chunkCount += toEmbed.length - toDelete.length;
        if (this.chunkCount < 0) this.chunkCount = 0;

        this.cfg.channels.indexing.debug(
            `${relPath}: +${toEmbed.length} -${toDelete.length} chunks.`,
        );
    }

    /** Remove all indexed chunks for a deleted file. */
    private async deleteFile(absolutePath: string): Promise<void> {
        const relPath = path.relative(this.cfg.workspaceRoot, absolutePath)
            .replace(/\\/g, '/');

        const existing = this.manifest.get(relPath);
        if (!existing) return;

        await this.cfg.store.delete({ filePath: relPath });

        this.chunkCount -= existing.size;
        if (this.chunkCount < 0) this.chunkCount = 0;
        this.manifest.delete(relPath);

        this.cfg.channels.indexing.debug(`Deleted chunks for ${relPath}.`);
    }

    // ── Ignore check ──────────────────────────────────────────────────────────

    private isIgnored(absolutePath: string): boolean {
        const rel = path.relative(this.cfg.workspaceRoot, absolutePath).replace(/\\/g, '/');
        return this.cfg.ignoreFilter.isIgnored(rel);
    }

    // ── Backpressure ──────────────────────────────────────────────────────────

    private enterPause(_reason: string): void {
        if (this.paused) return;
        this.paused = true;
        this.emitProgress();
        this.scheduleHealthPoll();
    }

    private scheduleHealthPoll(): void {
        this.healthTimer = setTimeout(async () => {
            const healthy = await this.cfg.embedder.embed(['ping'])
                .then(() => true)
                .catch(() => false);
            if (healthy) {
                this.cfg.channels.indexing.info('Embedder recovered — resuming indexer.');
                this.paused = false;
                this.emitProgress();
                void this.drainQueue();
            } else if (!this.stopping) {
                this.scheduleHealthPoll();
            }
        }, HEALTH_POLL);
    }

    // ── Progress ──────────────────────────────────────────────────────────────

    private bump(): void {
        this.indexDone = Math.min(this.indexDone + 1, this.indexTotal);
        this.emitProgress();
    }

    private emitProgress(): void {
        if (this.stopping) {
            this.cfg.onProgress({ state: 'idle', chunks: this.chunkCount });
            return;
        }
        if (this.paused) {
            this.cfg.onProgress({ state: 'paused', reason: 'Embedder unreachable', chunks: this.chunkCount });
            return;
        }
        if (this.indexTotal > 0 && this.indexDone < this.indexTotal) {
            this.cfg.onProgress({ state: 'indexing', done: this.indexDone, total: this.indexTotal });
            return;
        }
        this.cfg.onProgress({ state: 'idle', chunks: this.chunkCount });
    }

    // ── Stats ─────────────────────────────────────────────────────────────────

    get totalChunks(): number { return this.chunkCount; }

    getManifestSummary(): Array<{ filePath: string; chunks: number }> {
        return [...this.manifest.entries()].map(([fp, m]) => ({
            filePath: fp,
            chunks:   m.size,
        }));
    }
}
