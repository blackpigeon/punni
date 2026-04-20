// Walker — depth-first pre-order iteration over a Task tree.
// Provides helpers to find the next pending task and propagate
// parent completion when all children reach a terminal state.
// See docs/SPEC.md §4.2 (M6).

import type { Task, TaskStatus } from './Parser.js';

// ── Flatten ───────────────────────────────────────────────────────────────────

/**
 * Return all tasks in depth-first pre-order (document order).
 * Parents appear before their children.
 */
export function flatten(roots: Task[]): Task[] {
    const result: Task[] = [];
    function visit(tasks: Task[]): void {
        for (const t of tasks) {
            result.push(t);
            if (t.children.length > 0) visit(t.children);
        }
    }
    visit(roots);
    return result;
}

// ── Next pending ──────────────────────────────────────────────────────────────

/**
 * Return the first task with status 'pending' in document order,
 * or `undefined` when all tasks have reached a terminal state.
 *
 * A parent task with pending children is NOT returned directly — the
 * children are iterated first (depth-first).  If a parent has no children,
 * it is returned as-is.
 */
export function nextPending(roots: Task[]): Task | undefined {
    // We skip parent tasks that still have pending children — the loop engine
    // should complete the children first and let propagateCompletion promote
    // the parent automatically.
    function find(tasks: Task[]): Task | undefined {
        for (const t of tasks) {
            if (t.status !== 'pending') continue;

            if (t.children.length > 0) {
                // Recurse into children first.
                const child = find(t.children);
                if (child) return child;
                // All children are terminal — parent will be promoted by
                // propagateCompletion; skip for now (it will be caught on the
                // next call after propagation).
            } else {
                return t;
            }
        }
        return undefined;
    }
    return find(roots);
}

// ── Propagate completion ──────────────────────────────────────────────────────

/**
 * After updating a leaf task's status, propagate upward:
 * if all children of a parent are terminal (done / skipped / failed),
 * mark the parent as 'done'.
 *
 * Mutates the tree in place.
 * Returns the list of tasks whose status was automatically promoted.
 */
export function propagateCompletion(roots: Task[]): Task[] {
    const promoted: Task[] = [];

    function isTerminal(status: TaskStatus): boolean {
        return status !== 'pending';
    }

    function allChildrenTerminal(task: Task): boolean {
        return task.children.every(c => isTerminal(c.status));
    }

    function visit(tasks: Task[]): void {
        for (const t of tasks) {
            if (t.children.length > 0) {
                visit(t.children);
                if (t.status === 'pending' && allChildrenTerminal(t)) {
                    t.status = 'done';
                    promoted.push(t);
                }
            }
        }
    }

    visit(roots);
    return promoted;
}

// ── Progress summary ──────────────────────────────────────────────────────────

export interface ProgressSummary {
    total:    number;
    done:     number;
    skipped:  number;
    failed:   number;
    pending:  number;
}

/** Compute a progress summary across the flattened task list. */
export function progressSummary(roots: Task[]): ProgressSummary {
    const all = flatten(roots);
    return {
        total:   all.length,
        done:    all.filter(t => t.status === 'done').length,
        skipped: all.filter(t => t.status === 'skipped').length,
        failed:  all.filter(t => t.status === 'failed').length,
        pending: all.filter(t => t.status === 'pending').length,
    };
}
