// Sandbox — enforces that all tool file-system paths stay within the workspace root.
// Resolves symlinks where possible so that a symlink pointing outside cannot escape.
// See docs/SPEC.md §7 (security primitives).

import * as path from 'node:path';
import * as fs   from 'node:fs';

export class SandboxError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SandboxError';
    }
}

export class Sandbox {
    private readonly root: string;

    constructor(workspaceRoot: string) {
        this.root = Sandbox.tryRealpath(workspaceRoot);
    }

    /**
     * Resolve `inputPath` (absolute or relative to workspace root) and verify
     * the result is a descendant of the workspace root.
     *
     * For paths that do not exist yet (e.g. write_file creating a new file) the
     * parent directory is resolved instead so symlink-chasing still works.
     *
     * Throws `SandboxError` if the path escapes the workspace.
     */
    resolve(inputPath: string): string {
        // Convert to absolute.
        const abs = path.isAbsolute(inputPath)
            ? inputPath
            : path.resolve(this.root, inputPath);

        // Try resolving symlinks on the full path first.
        let real: string;
        try {
            real = fs.realpathSync(abs);
        } catch {
            // Path doesn't exist — resolve the nearest existing ancestor instead.
            real = this.resolveNonExistent(abs);
        }

        const normalReal = path.normalize(real);
        const normalRoot = path.normalize(this.root);

        if (normalReal !== normalRoot && !normalReal.startsWith(normalRoot + path.sep)) {
            throw new SandboxError(
                `Path "${inputPath}" resolves to "${normalReal}" which is outside ` +
                `the workspace root "${normalRoot}".`,
            );
        }

        return normalReal;
    }

    get workspaceRoot(): string {
        return this.root;
    }

    // ── Private ───────────────────────────────────────────────────────────────

    /**
     * Walk up the path until we find an existing ancestor, resolve its real
     * path, then re-append the remaining suffix.
     */
    private resolveNonExistent(abs: string): string {
        let current = abs;
        const suffix: string[] = [];

        while (true) {
            const parent = path.dirname(current);
            if (parent === current) {
                // Reached filesystem root without finding an existing node.
                return path.normalize(abs);
            }
            suffix.unshift(path.basename(current));
            current = parent;

            try {
                const realParent = fs.realpathSync(current);
                return path.join(realParent, ...suffix);
            } catch {
                // Keep walking up.
            }
        }
    }

    private static tryRealpath(p: string): string {
        try {
            return fs.realpathSync(p);
        } catch {
            return path.normalize(path.resolve(p));
        }
    }
}
