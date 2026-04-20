import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PermissionManager } from '../../src/agent/PermissionManager.js';
import type { PermissionDecision, PermissionRequest } from '../../src/agent/PermissionManager.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

function makeMemento() {
    const store = new Map<string, unknown>();
    return {
        get:    <T>(key: string, defaultValue: T): T => (store.has(key) ? store.get(key) as T : defaultValue),
        update: (key: string, value: unknown)        => { store.set(key, value); return Promise.resolve(); },
        keys:   ()                                   => [...store.keys()],
    };
}

function makeChannels() {
    return {
        punni:     { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        indexing:  { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        agent:     { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        loopAgent: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        audit:     { appendLine: vi.fn() },
    } as never;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('PermissionManager', () => {
    let memento: ReturnType<typeof makeMemento>;
    let channels: ReturnType<typeof makeChannels>;

    beforeEach(() => {
        memento  = makeMemento();
        channels = makeChannels();
    });

    it('allow-once allows the call without persisting state', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('allow-once');

        const pm = new PermissionManager(memento as never, channels, asker);

        const result = await pm.check('read_file', {});
        expect(result).toBe(true);
        expect(asker).toHaveBeenCalledOnce();

        // Second call should ask again (no session state set).
        await pm.check('read_file', {});
        expect(asker).toHaveBeenCalledTimes(2);
    });

    it('allow-session allows subsequent calls without prompting', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('allow-session');

        const pm = new PermissionManager(memento as never, channels, asker);

        await pm.check('write_file', {});
        await pm.check('write_file', {});
        await pm.check('write_file', {});

        // Asker only called once; session state covers the rest.
        expect(asker).toHaveBeenCalledOnce();
    });

    it('always-allow persists and skips future prompts', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('always-allow');

        const pm = new PermissionManager(memento as never, channels, asker);
        await pm.check('edit_file', {});

        // Build a new PM from the same memento (simulates restart).
        const pm2 = new PermissionManager(memento as never, channels, asker);
        await pm2.check('edit_file', {});

        // Total of 1 ask; second PM reads from persisted map.
        expect(asker).toHaveBeenCalledOnce();
    });

    it('deny blocks the call without persisting state', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('deny');

        const pm = new PermissionManager(memento as never, channels, asker);

        const result = await pm.check('run_terminal_command', {});
        expect(result).toBe(false);

        // Second call should ask again (no session state set).
        const result2 = await pm.check('run_terminal_command', {});
        expect(result2).toBe(false);
        expect(asker).toHaveBeenCalledTimes(2);
    });

    it('always-deny persists and blocks future calls', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('always-deny');

        const pm = new PermissionManager(memento as never, channels, asker);
        const r1 = await pm.check('run_terminal_command', {});
        expect(r1).toBe(false);

        // New PM from same memento — should deny without asking.
        const asker2 = vi.fn<[PermissionRequest], Promise<PermissionDecision>>();
        const pm2 = new PermissionManager(memento as never, channels, asker2);
        const r2 = await pm2.check('run_terminal_command', {});
        expect(r2).toBe(false);
        expect(asker2).not.toHaveBeenCalled();
    });

    it('bypass allows even without user prompt (but always-deny still blocks)', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>();

        const pm = new PermissionManager(memento as never, channels, asker);
        const result = await pm.check('read_file', {}, { bypass: true });
        expect(result).toBe(true);
        expect(asker).not.toHaveBeenCalled();
    });

    it('bypass is blocked by always-deny', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('always-deny');

        const pm = new PermissionManager(memento as never, channels, asker);
        await pm.check('run_terminal_command', {}); // sets always-deny

        const result = await pm.check('run_terminal_command', {}, { bypass: true });
        expect(result).toBe(false);
    });

    it('clearSession resets session allow/deny', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('allow-session');

        const pm = new PermissionManager(memento as never, channels, asker);
        await pm.check('read_file', {}); // populates session

        pm.clearSession();

        await pm.check('read_file', {}); // should ask again
        expect(asker).toHaveBeenCalledTimes(2);
    });

    it('logs every decision to audit channel', async () => {
        const asker = vi.fn<[PermissionRequest], Promise<PermissionDecision>>()
            .mockResolvedValue('allow-once');

        const pm = new PermissionManager(memento as never, channels, asker);
        await pm.check('read_file', { path: 'foo.ts' });

        expect(channels.audit.appendLine).toHaveBeenCalledOnce();
        const logged = JSON.parse((channels.audit.appendLine as ReturnType<typeof vi.fn>).mock.calls[0][0] as string);
        expect(logged.tool).toBe('read_file');
        expect(logged.decision).toBe('allow-once');
    });
});
