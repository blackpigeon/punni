// BM25 index for lexical (keyword) search within the fallback store.
// Parameters: k1 = 1.5, b = 0.75 (standard Okapi BM25 tuning).
// See docs/SPEC.md §4.5.2.

export interface BM25Doc {
    id:   string;
    text: string;
}

export interface BM25Result {
    id:    string;
    score: number;
}

export class BM25Index {
    private readonly k1 = 1.5;
    private readonly b  = 0.75;

    /** docId → term → raw frequency */
    private readonly docs   = new Map<string, Map<string, number>>();
    /** term → number of docs containing that term */
    private readonly df     = new Map<string, number>();
    /** docId → total term count */
    private readonly docLen = new Map<string, number>();
    private avgDocLen = 0;

    // ── Mutations ─────────────────────────────────────────────────────────────

    /** Add or replace a document. */
    upsert(doc: BM25Doc): void {
        const terms = tokenize(doc.text);
        const freq  = termFreq(terms);

        // Remove old df contribution if doc already exists.
        const old = this.docs.get(doc.id);
        if (old) {
            for (const term of old.keys()) {
                const cnt = (this.df.get(term) ?? 1) - 1;
                if (cnt <= 0) this.df.delete(term);
                else          this.df.set(term, cnt);
            }
        }

        this.docs.set(doc.id, freq);
        this.docLen.set(doc.id, terms.length);

        for (const term of freq.keys()) {
            this.df.set(term, (this.df.get(term) ?? 0) + 1);
        }

        this.recomputeAvg();
    }

    /** Remove a document by ID. */
    delete(id: string): void {
        const freq = this.docs.get(id);
        if (!freq) return;

        for (const term of freq.keys()) {
            const cnt = (this.df.get(term) ?? 1) - 1;
            if (cnt <= 0) this.df.delete(term);
            else          this.df.set(term, cnt);
        }

        this.docs.delete(id);
        this.docLen.delete(id);
        this.recomputeAvg();
    }

    // ── Query ─────────────────────────────────────────────────────────────────

    /** Return top-K documents scored against the query string. */
    search(query: string, topK: number): BM25Result[] {
        const queryTerms = tokenize(query);
        const N = this.docs.size;
        if (N === 0 || queryTerms.length === 0) return [];

        const scores = new Map<string, number>();

        for (const term of new Set(queryTerms)) {
            const df = this.df.get(term) ?? 0;
            if (df === 0) continue;

            // Robertson-Spärck Jones IDF variant (avoids negative values).
            const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);

            for (const [docId, freq] of this.docs) {
                const tf = freq.get(term) ?? 0;
                if (tf === 0) continue;

                const dl   = this.docLen.get(docId) ?? 0;
                const norm = 1 - this.b + this.b * (dl / (this.avgDocLen || 1));
                const s    = idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * norm));

                scores.set(docId, (scores.get(docId) ?? 0) + s);
            }
        }

        return [...scores.entries()]
            .map(([id, score]) => ({ id, score }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topK);
    }

    get size(): number { return this.docs.size; }

    // ── Private ───────────────────────────────────────────────────────────────

    private recomputeAvg(): void {
        const size = this.docLen.size;
        if (size === 0) { this.avgDocLen = 0; return; }
        let total = 0;
        for (const len of this.docLen.values()) total += len;
        this.avgDocLen = total / size;
    }
}

// ── Text helpers ──────────────────────────────────────────────────────────────

function tokenize(text: string): string[] {
    return text.toLowerCase().match(/\b[a-z][a-z0-9_]{1,}\b/g) ?? [];
}

function termFreq(terms: string[]): Map<string, number> {
    const freq = new Map<string, number>();
    for (const t of terms) freq.set(t, (freq.get(t) ?? 0) + 1);
    return freq;
}
