// Chunker — dispatches to the right strategy per file type.
//   • Markdown files  → heading-aware chunker
//   • Code files      → structural (regex-based symbol boundaries)
//   • Everything else → sliding-window
// Binary files and files > 500 KB are skipped.
// See docs/SPEC.md §4.3.2.

import * as path from 'path';
import { chunkId } from '../util/hash.js';

export interface Chunk {
    id:          string;
    filePath:    string;
    startLine:   number;   // 0-indexed
    endLine:     number;   // 0-indexed, inclusive
    text:        string;
    language?:   string;
    symbolName?: string;
    headingPath?: string[];
}

export interface ChunkOpts {
    chunkSize?: number;   // max chars per chunk (default 1500)
    overlap?:   number;   // overlap in chars    (default 150)
}

const MAX_FILE_BYTES = 500 * 1024;

// ── Public API ────────────────────────────────────────────────────────────────

/** Dispatch to the right chunker based on file extension and content. */
export function chunkFile(content: string, filePath: string, opts?: ChunkOpts): Chunk[] {
    if (content.length > MAX_FILE_BYTES) return [];
    if (isBinary(content))              return [];

    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.md' || ext === '.mdx' || ext === '.markdown') {
        return markdownChunker(content, filePath, opts);
    }

    if (STRUCTURAL_LANGUAGES.has(ext)) {
        return structuralChunker(content, filePath, ext, opts);
    }

    return slidingWindow(content, filePath, opts);
}

// ── Sliding-window chunker ────────────────────────────────────────────────────

export function slidingWindow(content: string, filePath: string, opts?: ChunkOpts): Chunk[] {
    const size    = opts?.chunkSize ?? 1500;
    const overlap = opts?.overlap   ?? 150;
    if (!content) return [];

    const lines:  string[] = content.split('\n');
    const chunks: Chunk[]  = [];

    let pos = 0;
    while (pos < content.length) {
        const end  = Math.min(pos + size, content.length);
        const text = content.slice(pos, end);

        const startLine = charToLine(pos, lines);
        const endLine   = charToLine(Math.max(0, end - 1), lines);

        chunks.push({
            id:        chunkId(filePath, startLine, text),
            filePath,
            startLine,
            endLine,
            text,
        });

        if (end >= content.length) break;
        pos = Math.max(pos + 1, end - overlap);
    }

    return chunks;
}

// ── Markdown heading-aware chunker ────────────────────────────────────────────

export function markdownChunker(content: string, filePath: string, opts?: ChunkOpts): Chunk[] {
    const size  = opts?.chunkSize ?? 1500;
    const lines = content.split('\n');
    const chunks: Chunk[] = [];

    const headingStack: string[] = [];
    let sectionText      = '';
    let sectionStartLine = 0;
    let charPos          = 0;

    const flush = (currentLineIdx: number): void => {
        const trimmed = sectionText.trimEnd();
        if (!trimmed) return;

        if (trimmed.length <= size) {
            chunks.push({
                id:          chunkId(filePath, sectionStartLine, trimmed),
                filePath,
                startLine:   sectionStartLine,
                endLine:     Math.max(sectionStartLine, currentLineIdx - 1),
                text:        trimmed,
                headingPath: headingStack.length ? [...headingStack] : undefined,
            });
        } else {
            // Fall back to sliding window within the section, offset line numbers.
            const sub = slidingWindow(trimmed, filePath, opts);
            for (const c of sub) {
                chunks.push({
                    ...c,
                    id:          chunkId(filePath, c.startLine + sectionStartLine, c.text),
                    startLine:   c.startLine + sectionStartLine,
                    endLine:     c.endLine   + sectionStartLine,
                    headingPath: headingStack.length ? [...headingStack] : undefined,
                });
            }
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const line  = lines[i];
        const match = /^(#{1,6})\s+(.+)$/.exec(line);

        if (match) {
            flush(i);

            const level = match[1].length;
            const title = match[2].trim();

            headingStack.splice(level - 1);
            headingStack[level - 1] = title;

            sectionStartLine = i;
            sectionText      = line + '\n';
        } else {
            sectionText += line + '\n';
        }

        charPos += line.length + 1;
    }

    flush(lines.length);
    return chunks;
}

// ── Structural (symbol-boundary) chunker ─────────────────────────────────────

/**
 * Per-extension regex whose first capture group is the declared symbol name.
 * Matches the first line of a top-level function / class / etc.
 */
const STRUCTURAL_PATTERNS: Record<string, RegExp> = {
    '.ts':    /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+|const\s+|let\s+|var\s+|interface\s+|type\s+|enum\s+|abstract\s+class\s+)(\w+)/,
    '.tsx':   /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+|const\s+|let\s+|var\s+|interface\s+|type\s+|enum\s+|abstract\s+class\s+)(\w+)/,
    '.js':    /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+|const\s+|let\s+|var\s+)(\w+)/,
    '.jsx':   /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+|const\s+|let\s+|var\s+)(\w+)/,
    '.mjs':   /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+|const\s+|let\s+|var\s+)(\w+)/,
    '.py':    /^(?:async\s+)?(?:def|class)\s+(\w+)/,
    '.go':    /^(?:func|type|var|const)\s+(\w+)/,
    '.rs':    /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+(\w+)/,
    '.java':  /^(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)*(?:class|interface|enum|record|@interface)\s+(\w+)/,
    '.cs':    /^(?:(?:public|private|protected|internal|static|abstract|sealed|partial|override|virtual|async)\s+)*(?:class|interface|struct|enum|record|delegate)\s+(\w+)/,
    '.rb':    /^(?:def|class|module)\s+(\w+)/,
    '.php':   /^(?:function|class|interface|trait|enum)\s+(\w+)/,
    '.swift': /^(?:(?:public|private|internal|open|fileprivate|static|class|override|final)\s+)*(?:func|class|struct|enum|protocol|extension)\s+(\w+)/,
    '.kt':    /^(?:(?:public|private|protected|internal|open|abstract|sealed|override|inline)\s+)*(?:fun|class|data\s+class|object|interface|enum\s+class)\s+(\w+)/,
    '.c':     /^(?:static\s+)?(?:\w+\s+)+(\w+)\s*\(/,
    '.cpp':   /^(?:static\s+)?(?:\w+\s+)+(\w+)\s*\(/,
    '.h':     /^(?:static\s+)?(?:\w+\s+)+(\w+)\s*\(/,
};

const STRUCTURAL_LANGUAGES = new Set(Object.keys(STRUCTURAL_PATTERNS));

export function structuralChunker(
    content: string,
    filePath: string,
    ext: string,
    opts?: ChunkOpts,
): Chunk[] {
    const size    = opts?.chunkSize ?? 1500;
    const overlap = opts?.overlap   ?? 150;
    const pattern = STRUCTURAL_PATTERNS[ext];
    if (!pattern) return slidingWindow(content, filePath, opts);

    const lines    = content.split('\n');
    const language = extToLanguage(ext);

    // Find top-level declaration boundaries (lines that start at column 0).
    const boundaries: Array<{ lineIdx: number; symbolName: string }> = [];
    for (let i = 0; i < lines.length; i++) {
        const m = pattern.exec(lines[i]);
        if (m && !lines[i].startsWith(' ') && !lines[i].startsWith('\t')) {
            boundaries.push({ lineIdx: i, symbolName: m[1] });
        }
    }

    if (boundaries.length === 0) return slidingWindow(content, filePath, opts);

    const sections: Array<{
        startLine:  number;
        endLine:    number;
        text:       string;
        symbolName: string;
    }> = [];

    // Preamble before the first declaration.
    if (boundaries[0].lineIdx > 0) {
        const text = lines.slice(0, boundaries[0].lineIdx).join('\n');
        if (text.trim()) {
            sections.push({ startLine: 0, endLine: boundaries[0].lineIdx - 1, text, symbolName: '' });
        }
    }

    for (let i = 0; i < boundaries.length; i++) {
        const start = boundaries[i].lineIdx;
        const end   = (boundaries[i + 1]?.lineIdx ?? lines.length) - 1;
        const text  = lines.slice(start, end + 1).join('\n');
        sections.push({ startLine: start, endLine: end, text, symbolName: boundaries[i].symbolName });
    }

    const chunks: Chunk[] = [];

    for (const section of sections) {
        if (section.text.length <= size) {
            chunks.push({
                id:          chunkId(filePath, section.startLine, section.text),
                filePath,
                startLine:   section.startLine,
                endLine:     section.endLine,
                text:        section.text,
                language,
                symbolName:  section.symbolName || undefined,
            });
        } else {
            // Large declaration → sliding window with symbol name prefix.
            const prefix = section.symbolName ? `// ${section.symbolName}\n` : '';
            const sub    = slidingWindow(section.text, filePath, { chunkSize: size, overlap });
            for (const c of sub) {
                const absStart = c.startLine + section.startLine;
                const absEnd   = c.endLine   + section.startLine;
                chunks.push({
                    id:          chunkId(filePath, absStart, c.text),
                    filePath,
                    startLine:   absStart,
                    endLine:     absEnd,
                    text:        prefix + c.text,
                    language,
                    symbolName:  section.symbolName || undefined,
                });
            }
        }
    }

    return chunks;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Returns true if the content looks like a binary file (null-byte heuristic). */
export function isBinary(content: string): boolean {
    return content.slice(0, 8192).includes('\x00');
}

/** Convert a character offset to a 0-indexed line number. */
function charToLine(charPos: number, lines: string[]): number {
    let pos = 0;
    for (let i = 0; i < lines.length; i++) {
        pos += lines[i].length + 1; // +1 for \n
        if (pos > charPos) return i;
    }
    return lines.length - 1;
}

function extToLanguage(ext: string): string {
    const map: Record<string, string> = {
        '.ts': 'typescript', '.tsx': 'typescript',
        '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript',
        '.py': 'python', '.go': 'go', '.rs': 'rust',
        '.java': 'java', '.cs': 'csharp', '.rb': 'ruby',
        '.php': 'php', '.swift': 'swift', '.kt': 'kotlin',
        '.c': 'c', '.cpp': 'cpp', '.h': 'c',
    };
    return map[ext] ?? ext.slice(1);
}
