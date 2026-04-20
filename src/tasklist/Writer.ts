// Writer — atomic single-line replacement for task checkboxes.
// Uses a temp-file + rename pattern so a crash mid-write never corrupts the
// task file.  Optionally appends an ISO-date comment and writes a sibling
// progress log.
// See docs/SPEC.md §4.2 (M6).

import * as fs   from 'node:fs';
import * as path from 'node:path';
import { STATUS_CHAR, type Task, type TaskStatus } from './Parser.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WriteOptions {
    /** Append `<!-- done: YYYY-MM-DD -->` to lines marked as done. */
    addTimestamp?: boolean;
    /** Write/append a `<taskFile>.progress.md` sibling log. */
    progressLog?:  boolean;
}

// ── markTask ──────────────────────────────────────────────────────────────────

/**
 * Atomically replace the checkbox marker on the line identified by `task`.
 *
 * Safety checks:
 * - Verifies the line still contains the *expected* old marker before writing.
 *   If the marker doesn't match, throws an `ExternalEditError` so the caller
 *   can pause the loop and prompt the user.
 * - Writes to a temp file first; renames atomically.  On failure the temp file
 *   is cleaned up and the original is untouched.
 */
export function markTask(
    filePath:  string,
    task:      Task,
    newStatus: TaskStatus,
    opts:      WriteOptions = {},
): void {
    const raw   = fs.readFileSync(filePath, 'utf-8');
    const lines = raw.split('\n');

    if (task.lineNumber >= lines.length) {
        throw new ExternalEditError(
            `Line ${task.lineNumber} no longer exists in ${filePath} ` +
            `(file has ${lines.length} lines). External edit detected.`,
        );
    }

    const current        = lines[task.lineNumber];
    const expectedMarker = `[${STATUS_CHAR[task.status]}]`;

    if (!current.includes(expectedMarker)) {
        throw new ExternalEditError(
            `External edit at line ${task.lineNumber}: ` +
            `expected "${expectedMarker}", got: ${current.trim().slice(0, 80)}`,
        );
    }

    let newLine = current.replace(/\[[ x~!]\]/i, `[${STATUS_CHAR[newStatus]}]`);

    if (opts.addTimestamp && newStatus === 'done') {
        const ts = new Date().toISOString().slice(0, 10);
        newLine  = newLine.trimEnd() + ` <!-- done: ${ts} -->`;
    }

    lines[task.lineNumber] = newLine;
    const newContent       = lines.join('\n');

    atomicWrite(filePath, newContent);
}

// ── snapshotLine ──────────────────────────────────────────────────────────────

/**
 * Return the raw text of a specific line for use in external-edit detection.
 * Call before starting work on a task; compare again after work completes.
 */
export function snapshotLine(filePath: string, lineNumber: number): string {
    const lines = fs.readFileSync(filePath, 'utf-8').split('\n');
    return lines[lineNumber] ?? '';
}

// ── appendProgressLog ─────────────────────────────────────────────────────────

/**
 * Append a timestamped entry to `<taskFile>.progress.md`.
 * Creates the file if it does not exist (append is idempotent).
 */
export function appendProgressLog(taskFilePath: string, message: string): void {
    const logPath = taskFilePath.replace(/\.md$/i, '.progress.md');
    const entry   = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFileSync(logPath, entry, 'utf-8');
}

// ── ExternalEditError ─────────────────────────────────────────────────────────

/** Thrown when the task file was modified externally between read and write. */
export class ExternalEditError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ExternalEditError';
    }
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function atomicWrite(filePath: string, content: string): void {
    const dir     = path.dirname(filePath);
    const tmpPath = path.join(dir, `.punni-tmp-${process.pid}-${Date.now()}.md`);
    try {
        fs.writeFileSync(tmpPath, content, 'utf-8');
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        // Best-effort cleanup of the temp file; don't mask the original error.
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw err;
    }
}
