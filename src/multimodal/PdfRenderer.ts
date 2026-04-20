// PdfRenderer — extracts readable text from PDF buffers without external dependencies.
// Uses pattern matching on the raw PDF content stream to find text objects.
// Works for text-layer PDFs (digitally created). Image-only (scanned) PDFs return empty string.
// See docs/SPEC.md §4.8.4.

/**
 * Extract text content from a PDF buffer.
 * Returns the extracted text, or an empty string for image-only PDFs.
 * Caps extraction at `maxPages` pages.
 */
export function extractPdfText(buffer: Buffer, maxPages = 10): string {
    // Read as Latin-1 so raw bytes survive round-trip without corruption.
    const raw = buffer.toString('latin1');

    const parts: string[] = [];

    // ── Approach 1: BT…ET text-object blocks ─────────────────────────────────
    // PDF text is placed between BT (Begin Text) and ET (End Text) operators.
    const btEtRegex = /BT[\s\S]*?ET/g;
    let btMatch: RegExpExecArray | null;

    while ((btMatch = btEtRegex.exec(raw)) !== null) {
        const block = btMatch[0];

        // Tj: show string literal  →  (Hello World) Tj
        const tjRegex = /\(([^)\\]*(?:\\.[^)\\]*)*)\)\s*Tj/g;
        let tjMatch: RegExpExecArray | null;
        while ((tjMatch = tjRegex.exec(block)) !== null) {
            const decoded = decodePdfString(tjMatch[1]);
            if (decoded.trim()) parts.push(decoded);
        }

        // TJ: show string array   →  [(Hello) 20 (World)] TJ
        const tjArrayRegex = /\[([^\]]*)\]\s*TJ/g;
        let tjArr: RegExpExecArray | null;
        while ((tjArr = tjArrayRegex.exec(block)) !== null) {
            const entries = tjArr[1].match(/\(([^)\\]*(?:\\.[^)\\]*)*)\)/g) ?? [];
            for (const entry of entries) {
                const decoded = decodePdfString(entry.slice(1, -1));
                if (decoded.trim()) parts.push(decoded);
            }
        }
    }

    // ── Approach 2: stream/endstream with text fragments ─────────────────────
    // Fallback for PDFs where BT/ET approach yields nothing.
    if (parts.length === 0) {
        const streamRegex = /stream[\r\n]([\s\S]*?)endstream/g;
        let streamMatch: RegExpExecArray | null;

        while ((streamMatch = streamRegex.exec(raw)) !== null) {
            const content = streamMatch[1];
            // Only process streams that contain text operators (Tj, TJ, Tf etc.)
            if (!/\bTj\b|\bTJ\b|\bTf\b/.test(content)) continue;

            const stringHits = content.match(/\(([^)]{1,300})\)/g) ?? [];
            for (const hit of stringHits) {
                const s = decodePdfString(hit.slice(1, -1));
                if (isPrintable(s)) parts.push(s);
            }
        }
    }

    const text = parts.join(' ').replace(/\s+/g, ' ').trim();

    // Basic page-cap heuristic: assume ~500 chars per page, truncate if needed.
    const charLimit = maxPages * 3000;
    return text.length > charLimit ? text.slice(0, charLimit) + ' [truncated]' : text;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function decodePdfString(raw: string): string {
    return raw
        .replace(/\\n/g, ' ')
        .replace(/\\r/g, ' ')
        .replace(/\\t/g, ' ')
        .replace(/\\(.)/g, '$1') // unescape remaining backslash sequences
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''); // strip control chars
}

function isPrintable(s: string): boolean {
    // Must have at least 3 printable ASCII characters.
    const printable = s.replace(/[^\x20-\x7e]/g, '');
    return printable.length >= 3;
}
