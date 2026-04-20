import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs   from 'node:fs';
import * as path from 'node:path';
import * as os   from 'node:os';
import { Sandbox, SandboxError } from '../../src/agent/Sandbox.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpRoot: string;

beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punni-sandbox-'));
});

afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Sandbox', () => {
    it('resolves an existing file inside the workspace', () => {
        const file = path.join(tmpRoot, 'hello.txt');
        fs.writeFileSync(file, 'hi');

        const sb = new Sandbox(tmpRoot);
        expect(sb.resolve('hello.txt')).toBe(fs.realpathSync(file));
    });

    it('resolves an absolute path inside the workspace', () => {
        const file = path.join(tmpRoot, 'sub', 'file.ts');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');

        const sb = new Sandbox(tmpRoot);
        expect(sb.resolve(file)).toBe(fs.realpathSync(file));
    });

    it('resolves a non-existent file whose parent exists', () => {
        const sb   = new Sandbox(tmpRoot);
        const dest = sb.resolve('new-file.ts');
        expect(dest.startsWith(fs.realpathSync(tmpRoot))).toBe(true);
        expect(path.basename(dest)).toBe('new-file.ts');
    });

    it('throws SandboxError for .. escape attempt', () => {
        const sb = new Sandbox(tmpRoot);
        expect(() => sb.resolve('../outside.txt')).toThrow(SandboxError);
    });

    it('throws SandboxError for absolute path outside workspace', () => {
        const sb = new Sandbox(tmpRoot);
        expect(() => sb.resolve(os.tmpdir() + '/evil.sh')).toThrow(SandboxError);
    });

    it('throws SandboxError for deeply nested .. escape', () => {
        const sb = new Sandbox(tmpRoot);
        expect(() => sb.resolve('a/b/../../../../../../etc/passwd')).toThrow(SandboxError);
    });

    it('allows access to the workspace root itself', () => {
        const sb = new Sandbox(tmpRoot);
        expect(() => sb.resolve('.')).not.toThrow();
    });

    it('exposes workspaceRoot', () => {
        const sb = new Sandbox(tmpRoot);
        expect(sb.workspaceRoot).toBe(fs.realpathSync(tmpRoot));
    });
});
