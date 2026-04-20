// PermissionManager — per-tool allow/deny state machine with workspaceState persistence.
// Decision hierarchy (first match wins):
//   always-allow / always-deny  (persisted to workspaceState across sessions)
//   allow-session / session-deny (in-memory, cleared on deactivate / mode change)
//   ask user (via webview ToolCard)
// Every decision is logged as a JSON line to the Punni: Audit output channel.
// See docs/SPEC.md §7.

import type * as vscode from 'vscode';
import type { Channels } from '../logging/channels.js';

// ── Public types ──────────────────────────────────────────────────────────────

export type PermissionDecision =
    | 'allow-once'
    | 'allow-session'
    | 'always-allow'
    | 'deny'
    | 'always-deny';

export interface PermissionRequest {
    /** Unique ID — used to correlate the webview round-trip. */
    requestId: string;
    toolName:  string;
    args:      Record<string, unknown>;
}

/**
 * Function provided by the caller (agent mode) that sends the request to the
 * webview ToolCard and returns a Promise that resolves when the user responds.
 */
export type PermissionAsker = (req: PermissionRequest) => Promise<PermissionDecision>;

// ── Persisted state shape ─────────────────────────────────────────────────────

type PersistedLevel = 'always-allow' | 'always-deny';
type PersistedMap   = Record<string, PersistedLevel>;

const PERSIST_KEY = 'punni.permissions';

// ── PermissionManager ─────────────────────────────────────────────────────────

export class PermissionManager {
    private readonly sessionAllow = new Set<string>();
    private readonly sessionDeny  = new Set<string>();

    constructor(
        private readonly workspaceState: vscode.Memento,
        private readonly channels:       Channels,
        private readonly asker:          PermissionAsker,
    ) {}

    /**
     * Check whether the named tool is allowed to run.
     * Returns `true` (proceed) or `false` (block).
     *
     * @param bypass - When true (Loop Agent armed state) skip the user prompt
     *                 and allow immediately; still logs the decision.
     */
    async check(
        toolName: string,
        args:     Record<string, unknown>,
        opts:     { bypass?: boolean } = {},
    ): Promise<boolean> {
        // Bypass — Loop Agent armed mode; denylist and always-deny still win.
        if (opts.bypass) {
            const persisted = this.getPersistedMap();
            if (persisted[toolName] === 'always-deny') {
                this.log(toolName, args, 'always-deny', 'persisted');
                return false;
            }
            if (this.sessionDeny.has(toolName)) {
                this.log(toolName, args, 'deny', 'session');
                return false;
            }
            this.log(toolName, args, 'allow-session', 'bypass');
            return true;
        }

        // 1. Persisted always-allow / always-deny.
        const persisted = this.getPersistedMap();
        if (persisted[toolName] === 'always-allow') {
            this.log(toolName, args, 'always-allow', 'persisted');
            return true;
        }
        if (persisted[toolName] === 'always-deny') {
            this.log(toolName, args, 'always-deny', 'persisted');
            return false;
        }

        // 2. Session-scoped allow/deny.
        if (this.sessionAllow.has(toolName)) {
            this.log(toolName, args, 'allow-session', 'session');
            return true;
        }
        if (this.sessionDeny.has(toolName)) {
            this.log(toolName, args, 'deny', 'session');
            return false;
        }

        // 3. Ask the user via the webview ToolCard.
        const requestId = globalThis.crypto.randomUUID();
        const decision  = await this.asker({ requestId, toolName, args });
        this.applyDecision(toolName, decision);
        this.log(toolName, args, decision, 'user');

        return decision !== 'deny' && decision !== 'always-deny';
    }

    /** Clear in-memory session allow/deny sets (call on deactivate / mode switch). */
    clearSession(): void {
        this.sessionAllow.clear();
        this.sessionDeny.clear();
    }

    /** Reset a tool's persisted level (for testing / settings UI). */
    clearPersisted(toolName: string): void {
        const m = this.getPersistedMap();
        delete m[toolName];
        void this.workspaceState.update(PERSIST_KEY, m);
    }

    // ── Private ───────────────────────────────────────────────────────────────

    private applyDecision(toolName: string, decision: PermissionDecision): void {
        switch (decision) {
            case 'allow-once':
                break; // No state change.

            case 'allow-session':
                this.sessionAllow.add(toolName);
                break;

            case 'always-allow': {
                const m = this.getPersistedMap();
                m[toolName] = 'always-allow';
                void this.workspaceState.update(PERSIST_KEY, m);
                break;
            }

            case 'deny':
                break; // No state change.

            case 'always-deny': {
                const m = this.getPersistedMap();
                m[toolName] = 'always-deny';
                void this.workspaceState.update(PERSIST_KEY, m);
                this.sessionDeny.add(toolName);
                break;
            }
        }
    }

    private getPersistedMap(): PersistedMap {
        return this.workspaceState.get<PersistedMap>(PERSIST_KEY, {});
    }

    private log(
        toolName: string,
        args:     Record<string, unknown>,
        decision: PermissionDecision,
        source:   'persisted' | 'session' | 'user' | 'bypass',
    ): void {
        const entry = {
            timestamp: new Date().toISOString(),
            tool:      toolName,
            args,
            decision,
            source,
        };
        this.channels.audit.appendLine(JSON.stringify(entry));
    }
}
