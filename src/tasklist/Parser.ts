// Parser for Markdown task-list files.
// Supports - [ ], - [x], - [~], - [!], * [ ], and numbered variants (1. [ ]).
// Builds a nested Task tree preserving document order.
// Extracts sub-bullet acceptance criteria and preceding heading paths.
// See docs/SPEC.md §4.2 (M6).

// ── Types ─────────────────────────────────────────────────────────────────────

export type TaskStatus = 'pending' | 'done' | 'skipped' | 'failed';

export interface Task {
    /** Stable ID: "L<lineNumber>" */
    id:          string;
    /** Task description without the checkbox prefix. */
    text:        string;
    status:      TaskStatus;
    /** Sub-bullet acceptance criteria lines (non-checkbox bullets below this task). */
    criteria:    string[];
    /** Ancestor heading titles joined with " > ", e.g. "M6 > Guardrails". */
    headingPath: string;
    /** 0-based line index in the original file. */
    lineNumber:  number;
    /** Number of leading spaces on this line. */
    indent:      number;
    /** Nested child tasks (deeper indent). */
    children:    Task[];
    /** Full original line (untrimmed). */
    raw:         string;
}

// ── Regex ─────────────────────────────────────────────────────────────────────

// Group 1: leading spaces, Group 2: bullet, Group 3: status char, Group 4: text
const CHECKBOX_RE  = /^(\s*)([-*]|\d+\.)\s+\[([x~! ])\]\s+(.*)/i;
// Group 1: hashes, Group 2: heading text
const HEADING_RE   = /^(#{1,6})\s+(.*)/;
// Group 1: leading spaces, Group 2: bullet, Group 3: text — non-checkbox bullet
const CRITERIA_RE  = /^(\s*)([-*]|\d+\.)\s+(?!\[[ x~!]\])(.+)/i;

// ── Status helpers ────────────────────────────────────────────────────────────

export const STATUS_CHAR: Record<TaskStatus, string> = {
    pending:  ' ',
    done:     'x',
    skipped:  '~',
    failed:   '!',
};

export function statusFromChar(ch: string): TaskStatus {
    switch (ch.toLowerCase()) {
        case 'x': return 'done';
        case '~': return 'skipped';
        case '!': return 'failed';
        default:  return 'pending';
    }
}

// ── parseTaskFile ─────────────────────────────────────────────────────────────

/**
 * Parse a Markdown file into a tree of Task nodes.
 * Root-level tasks have no parent; nested tasks have deeper indentation.
 */
export function parseTaskFile(content: string): Task[] {
    const lines          = content.split('\n');
    const headingStack:  string[] = [];
    const roots:         Task[]   = [];
    // Each entry tracks the indent level and the corresponding task so we can
    // attach children and criteria to the correct parent.
    const stack: Array<{ indent: number; task: Task }> = [];

    for (let i = 0; i < lines.length; i++) {
        const raw  = lines[i];

        // ── Heading ──────────────────────────────────────────────────────────
        const hm = HEADING_RE.exec(raw);
        if (hm) {
            const level = hm[1].length;
            // Trim headings at this level and deeper.
            while (headingStack.length >= level) headingStack.pop();
            headingStack.push(hm[2].trim());
            // New section resets the nesting stack.
            stack.length = 0;
            continue;
        }

        // ── Checkbox line ────────────────────────────────────────────────────
        const cm = CHECKBOX_RE.exec(raw);
        if (cm) {
            const indent = cm[1].length;
            const task: Task = {
                id:          `L${i}`,
                text:        cm[4].trim(),
                status:      statusFromChar(cm[3]),
                criteria:    [],
                headingPath: headingStack.join(' > '),
                lineNumber:  i,
                indent,
                children:    [],
                raw,
            };

            // Pop entries that are at the same or deeper indent — they are
            // siblings or finished sub-trees, not parents.
            while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
                stack.pop();
            }

            if (stack.length > 0) {
                stack[stack.length - 1].task.children.push(task);
            } else {
                roots.push(task);
            }
            stack.push({ indent, task });
            continue;
        }

        // ── Non-checkbox bullet (acceptance criteria) ─────────────────────
        const bm = CRITERIA_RE.exec(raw);
        if (bm && stack.length > 0) {
            const bIndent = bm[1].length;
            const top     = stack[stack.length - 1];
            // Only attach as criteria if this bullet is deeper than the task.
            if (bIndent > top.indent) {
                top.task.criteria.push(bm[3].trim());
            }
        }
    }

    return roots;
}

// ── Convenience ───────────────────────────────────────────────────────────────

/** Count tasks by status across the entire tree. */
export function countByStatus(roots: Task[]): Record<TaskStatus, number> {
    const counts: Record<TaskStatus, number> = {
        pending: 0, done: 0, skipped: 0, failed: 0,
    };
    function visit(tasks: Task[]): void {
        for (const t of tasks) {
            counts[t.status]++;
            if (t.children.length > 0) visit(t.children);
        }
    }
    visit(roots);
    return counts;
}
