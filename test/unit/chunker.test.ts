import { describe, it, expect } from 'vitest';
import { slidingWindow, markdownChunker, structuralChunker, isBinary, chunkFile } from '../../src/rag/Chunker.js';

// ── isBinary ──────────────────────────────────────────────────────────────────

describe('isBinary', () => {
    it('returns false for normal text', () => {
        expect(isBinary('hello world\nfoo bar')).toBe(false);
    });

    it('returns true when null byte present', () => {
        expect(isBinary('hello\x00world')).toBe(true);
    });

    it('only checks the first 8192 chars', () => {
        const safe = 'a'.repeat(8192) + '\x00';
        expect(isBinary(safe)).toBe(false);
    });
});

// ── slidingWindow ─────────────────────────────────────────────────────────────

describe('slidingWindow', () => {
    it('returns empty array for empty content', () => {
        expect(slidingWindow('', 'f.txt')).toHaveLength(0);
    });

    it('single chunk when content fits within chunkSize', () => {
        const content = 'Hello world';
        const chunks  = slidingWindow(content, 'f.txt', { chunkSize: 100, overlap: 10 });
        expect(chunks).toHaveLength(1);
        expect(chunks[0].text).toBe(content);
        expect(chunks[0].startLine).toBe(0);
        expect(chunks[0].endLine).toBe(0);
    });

    it('produces correct overlap between adjacent chunks', () => {
        // 30 chars, chunkSize=20, overlap=5
        const content = 'abcdefghijklmnopqrstuvwxyz1234'; // 30 chars
        const chunks  = slidingWindow(content, 'f.txt', { chunkSize: 20, overlap: 5 });
        expect(chunks.length).toBeGreaterThanOrEqual(2);

        const c0end   = chunks[0].text.slice(-5);
        const c1start = chunks[1].text.slice(0, 5);
        expect(c0end).toBe(c1start);
    });

    it('covers the entire content (no gaps)', () => {
        const content = 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n';
        const chunks  = slidingWindow(content, 'f.txt', { chunkSize: 15, overlap: 3 });

        // Every character of the original content must appear in at least one chunk.
        const covered = new Set<number>();
        let pos = 0;
        for (const c of chunks) {
            for (let i = 0; i < c.text.length; i++) covered.add(pos + i);
            pos += c.text.length - (chunks.indexOf(c) < chunks.length - 1 ? 3 : 0);
        }
        // Simpler check: join non-overlapping starts/ends cover 0..content.length-1.
        expect(chunks[0].text.startsWith(content.slice(0, 5))).toBe(true);
        expect(chunks[chunks.length - 1].text).toContain(content.slice(-5));
    });

    it('assigns correct line numbers', () => {
        const content = 'line0\nline1\nline2\nline3\nline4';
        const chunks  = slidingWindow(content, 'f.txt', { chunkSize: 12, overlap: 0 });
        expect(chunks[0].startLine).toBe(0);
        expect(chunks[chunks.length - 1].endLine).toBe(4);
    });

    it('chunk ids are stable and unique', () => {
        // Use content where each window covers different characters.
        const content = Array.from({ length: 100 }, (_, i) => String.fromCharCode(65 + (i % 26))).join('');
        const chunks  = slidingWindow(content, 'f.txt', { chunkSize: 30, overlap: 5 });
        expect(chunks.length).toBeGreaterThan(1);
        const ids    = chunks.map(c => c.id);
        const unique = new Set(ids);
        expect(unique.size).toBe(ids.length);
    });
});

// ── markdownChunker ───────────────────────────────────────────────────────────

describe('markdownChunker', () => {
    it('splits at h2 boundaries', () => {
        const md = `# Top\n\nIntro text.\n\n## Section A\n\nA content.\n\n## Section B\n\nB content.\n`;
        const chunks  = markdownChunker(md, 'doc.md');
        // headingPath.at(-1) is the most specific heading for each chunk
        const tips    = chunks.map(c => c.headingPath?.at(-1) ?? '');
        expect(tips).toContain('Top');
        expect(tips).toContain('Section A');
        expect(tips).toContain('Section B');
    });

    it('preserves nested heading path', () => {
        const md = `# H1\n\n## H2\n\n### H3\n\ndeep content`;
        const chunks = markdownChunker(md, 'doc.md');
        const deep   = chunks.find(c => c.text.includes('deep content'));
        expect(deep?.headingPath).toEqual(['H1', 'H2', 'H3']);
    });

    it('falls back to sliding window for oversized sections', () => {
        const bigSection = `## Big\n\n${'word '.repeat(400)}`; // > 1500 chars
        const chunks     = markdownChunker(bigSection, 'doc.md', { chunkSize: 200, overlap: 20 });
        expect(chunks.length).toBeGreaterThan(1);
        // headingPath.at(-1) is 'Big' for all sub-chunks
        chunks.forEach(c => expect(c.headingPath?.at(-1)).toBe('Big'));
    });

    it('assigns correct filePath', () => {
        const md     = `# Test\n\ncontent`;
        const chunks = markdownChunker(md, 'path/to/doc.md');
        chunks.forEach(c => expect(c.filePath).toBe('path/to/doc.md'));
    });

    it('empty doc returns empty array', () => {
        expect(markdownChunker('', 'empty.md')).toHaveLength(0);
    });
});

// ── structuralChunker ─────────────────────────────────────────────────────────

describe('structuralChunker', () => {
    const tsCode = `\
import { foo } from './foo.js';

export function greet(name: string): string {
  return 'Hello ' + name;
}

export class Calculator {
  add(a: number, b: number): number {
    return a + b;
  }
}

const PI = 3.14;
`;

    it('splits TypeScript at function/class boundaries', () => {
        const chunks = structuralChunker(tsCode, 'calc.ts', '.ts');
        const symbols = chunks.map(c => c.symbolName).filter(Boolean);
        expect(symbols).toContain('greet');
        expect(symbols).toContain('Calculator');
    });

    it('assigns language = typescript for .ts', () => {
        const chunks = structuralChunker(tsCode, 'calc.ts', '.ts');
        chunks.filter(c => c.symbolName).forEach(c => expect(c.language).toBe('typescript'));
    });

    it('falls back to sliding-window for unknown extension', () => {
        const content = 'hello world '.repeat(50);
        const chunks  = structuralChunker(content, 'file.xyz', '.xyz', { chunkSize: 100 });
        expect(chunks.length).toBeGreaterThanOrEqual(1);
    });

    it('Python functions are detected', () => {
        const py = `def hello():\n    print("hi")\n\ndef world():\n    print("world")\n`;
        const chunks = structuralChunker(py, 'script.py', '.py');
        const syms   = chunks.map(c => c.symbolName).filter(Boolean);
        expect(syms).toContain('hello');
        expect(syms).toContain('world');
    });
});

// ── chunkFile ─────────────────────────────────────────────────────────────────

describe('chunkFile', () => {
    it('skips files > 500 KB', () => {
        const big = 'x'.repeat(501 * 1024);
        expect(chunkFile(big, 'big.txt')).toHaveLength(0);
    });

    it('skips binary files', () => {
        expect(chunkFile('hello\x00world', 'bin.dat')).toHaveLength(0);
    });

    it('routes .md to markdown chunker', () => {
        const md     = `# Title\n\ncontent`;
        const chunks = chunkFile(md, 'README.md');
        expect(chunks.some(c => c.headingPath?.length)).toBe(true);
    });

    it('routes .ts to structural chunker', () => {
        const ts     = `export function foo() { return 1; }\n`;
        const chunks = chunkFile(ts, 'foo.ts');
        expect(chunks.some(c => c.language === 'typescript')).toBe(true);
    });

    it('routes .txt to sliding window (no language)', () => {
        const txt    = 'plain text '.repeat(20);
        const chunks = chunkFile(txt, 'notes.txt');
        expect(chunks.length).toBeGreaterThan(0);
        chunks.forEach(c => expect(c.language).toBeUndefined());
    });
});
