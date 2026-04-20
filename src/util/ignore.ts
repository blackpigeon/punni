// IgnoreFilter — applies .gitignore, .punniignore, hard defaults, and extra patterns.
// Rules are loaded synchronously from the workspace root at construction time.
// See docs/SPEC.md §4.3.2.

import * as fs   from 'fs';
import * as path from 'path';

const HARD_DEFAULTS: string[] = [
    'node_modules', '.git', '.hg', '.svn',
    'out', 'dist', 'build', '.cache', '.turbo', '.next', '.nuxt',
    '__pycache__', '.venv', 'venv', '.tox',
    '*.min.js', '*.min.css', '*.map',
    'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock',
    '*.vsix', '*.zip', '*.tar.gz', '*.tgz',
    '.DS_Store', 'Thumbs.db',
];

export interface IgnoreConfig {
    workspaceRoot: string;
    /** Additional patterns (from punni.indexer.extraIgnore). */
    extraPatterns?: string[];
}

type MatchFn = (rel: string, parts: string[]) => boolean;

export class IgnoreFilter {
    private readonly rules: MatchFn[];

    constructor(config: IgnoreConfig) {
        const raw = [
            ...HARD_DEFAULTS,
            ...readIgnoreFile(path.join(config.workspaceRoot, '.gitignore')),
            ...readIgnoreFile(path.join(config.workspaceRoot, '.punniignore')),
            ...(config.extraPatterns ?? []),
        ];
        this.rules = raw.map(buildMatcher);
    }

    /** Returns true if the relative path (forward-slash) should be skipped. */
    isIgnored(relativePath: string): boolean {
        const rel   = relativePath.replace(/\\/g, '/');
        const parts = rel.split('/');
        return this.rules.some(fn => fn(rel, parts));
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function readIgnoreFile(filePath: string): string[] {
    try {
        return fs
            .readFileSync(filePath, 'utf8')
            .split('\n')
            .map(l => l.trim())
            .filter(l => l.length > 0 && !l.startsWith('#'));
    } catch {
        return [];
    }
}

function buildMatcher(pattern: string): MatchFn {
    if (pattern.startsWith('!')) return () => false; // negation not supported

    const anchored = pattern.startsWith('/');
    const p        = anchored ? pattern.slice(1) : pattern;

    // Simple name (no slashes, no wildcards) — match any path segment.
    if (!p.includes('/') && !p.includes('*') && !p.includes('?')) {
        return (_rel, parts) => parts.some(seg => seg === p);
    }

    const re = globToRegex(p, anchored);
    return (rel) => re.test(rel);
}

function globToRegex(pattern: string, anchored: boolean): RegExp {
    const src = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\x00')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\x00/g, '.*');

    return anchored
        ? new RegExp(`^${src}(/|$)`)
        : new RegExp(`(^|/)${src}(/|$)`);
}
