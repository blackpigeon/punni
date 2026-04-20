// Stable chunk and workspace ID generation.
// See docs/SPEC.md §4.3.2.

import * as crypto from 'crypto';

/** SHA-256 of UTF-8 text, hex-encoded. */
export function sha256(text: string): string {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Stable chunk ID: `<filePath>#L<startLine>:<hash12>`.
 * Deterministic — same content at the same position always yields the same ID.
 */
export function chunkId(filePath: string, startLine: number, text: string): string {
    const hash = sha256(`${filePath}:${startLine}:${text}`).slice(0, 12);
    return `${filePath}#L${startLine}:${hash}`;
}

/** 16-char hex hash of the workspace root path — used for Qdrant collection names. */
export function workspaceHash(workspaceRoot: string): string {
    return sha256(workspaceRoot).slice(0, 16);
}
