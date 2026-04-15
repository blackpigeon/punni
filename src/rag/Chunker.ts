// Chunker — AST-aware for code, heading-aware for Markdown, sliding window otherwise.
// See docs/SPEC.md §4.3.2.
// Stub: implementation lands in milestone M2.

export interface Chunk {
    filePath: string;
    startLine: number;
    endLine: number;
    text: string;
    language?: string;
    symbolName?: string;
    headingPath?: string[];
}
