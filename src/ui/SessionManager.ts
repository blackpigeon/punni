import type * as vscode from 'vscode';
import type { PunniMode, SessionData, SessionMessage } from './rpc.js';

const STATE_KEY = 'punni.sessions.v1';

export class SessionManager {
    private readonly sessions = new Map<string, SessionData>();
    private _activeId: string | undefined;

    constructor(private readonly state: vscode.Memento) {
        this.load();
    }

    get activeId(): string | undefined { return this._activeId; }

    get active(): SessionData | undefined {
        return this._activeId ? this.sessions.get(this._activeId) : undefined;
    }

    /** All sessions sorted newest-first. */
    get all(): SessionData[] {
        return [...this.sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
    }

    create(): SessionData {
        const id = globalThis.crypto.randomUUID();
        const session: SessionData = {
            id,
            name:      `Session ${this.sessions.size + 1}`,
            createdAt: Date.now(),
            mode:      'ask',
            messages:  [],
        };
        this.sessions.set(id, session);
        this._activeId = id;
        this.persist();
        return session;
    }

    switch(id: string): SessionData | undefined {
        const s = this.sessions.get(id);
        if (s) { this._activeId = id; this.persist(); }
        return s;
    }

    delete(id: string): void {
        this.sessions.delete(id);
        if (this._activeId === id) {
            this._activeId = this.all[0]?.id;
        }
        if (this.sessions.size === 0) {
            this.create(); // always keep at least one session
        } else {
            this.persist();
        }
    }

    rename(id: string, name: string): void {
        const s = this.sessions.get(id);
        if (s) { s.name = name.trim() || s.name; this.persist(); }
    }

    appendMessage(msg: SessionMessage): void {
        this.active?.messages.push(msg);
        this.persist();
    }

    setMode(mode: PunniMode): void {
        const s = this.active;
        if (s) { s.mode = mode; this.persist(); }
    }

    private load(): void {
        const data = this.state.get<{ sessions: SessionData[]; activeId: string }>(STATE_KEY);
        if (data?.sessions?.length) {
            for (const s of data.sessions) {
                this.sessions.set(s.id, s);
            }
            this._activeId = this.sessions.has(data.activeId) ? data.activeId : this.all[0].id;
        } else {
            this.create();
        }
    }

    private persist(): void {
        void this.state.update(STATE_KEY, {
            sessions: this.all,
            activeId: this._activeId,
        });
    }
}
