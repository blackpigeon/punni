// ModeRouter — dispatches incoming webview messages to the active mode handler.
// Manages the AbortController lifecycle for streaming cancellation.
// Holds the PermissionManager and routes toolPermissionResponse messages to it.
// Owns the Loop Agent lifecycle: startLoopAgent / stopLoopAgent.
// See docs/SPEC.md §4.1.

import type * as vscode from 'vscode';
import type { LLMProvider } from '../providers/LLMProvider.js';
import type { Retriever } from '../rag/Retriever.js';
import type { Channels } from '../logging/channels.js';
import type { PunniSettings } from '../config/Settings.js';
import type { ExtensionMessage, PunniMode, WebviewMessage, PermissionDecision } from '../ui/rpc.js';
import { runAskMode } from './ask.js';
import { runAgentMode } from './agent.js';
import { runPlanMode } from './plan.js';
import { runLoopAgentMode } from './loopAgent.js';
import { Sandbox } from '../agent/Sandbox.js';
import { PermissionManager } from '../agent/PermissionManager.js';
import { ToolRuntime } from '../tools/ToolRuntime.js';
import type { StoredAttachment } from '../multimodal/AttachmentResolver.js';

export interface RouterDeps {
    provider: LLMProvider;
    retriever: Retriever;
    channels: Channels;
    settings: PunniSettings;
    workspaceState: vscode.Memento;
    workspaceRoot: string | undefined;
    postMessage: (msg: ExtensionMessage) => void;
    /** Path to the extension's globalStorageUri.fsPath (for Loop Agent progress). */
    globalStoragePath?: string;
    /** Called when Loop Agent arms / disarms so the extension can update the status bar. */
    onLoopAgentStateChange?: (armed: boolean) => void;
    /** Called whenever the active mode changes so the extension can update the status bar. */
    onModeChange?: (mode: PunniMode) => void;
}

export class ModeRouter {
    private currentMode: PunniMode = 'ask';
    private abort?: AbortController;

    // Pending permission requests from PermissionManager → webview round-trips.
    private readonly pendingPermissions = new Map<string, (decision: PermissionDecision) => void>();

    private readonly permissions: PermissionManager;

    // Loop Agent state — session-scoped, never persisted.
    private loopAbort?: AbortController;
    private _loopArmed = false;

    constructor(private readonly deps: RouterDeps) {
        // Build the PermissionAsker that sends a toolPermissionRequest to the
        // webview and waits for the matching toolPermissionResponse.
        const asker = (req: {
            requestId: string;
            toolName: string;
            args: Record<string, unknown>;
        }) =>
            new Promise<PermissionDecision>((resolve) => {
                this.pendingPermissions.set(req.requestId, resolve);
                deps.postMessage({
                    type: 'toolPermissionRequest',
                    requestId: req.requestId,
                    toolName: req.toolName,
                    args: req.args,
                });
            });

        this.permissions = new PermissionManager(deps.workspaceState, deps.channels, asker);
    }

    get mode(): PunniMode {
        return this.currentMode;
    }

    get loopArmed(): boolean {
        return this._loopArmed;
    }

    setMode(mode: PunniMode): void {
        this.currentMode = mode;
        this.deps.postMessage({ type: 'modeChanged', mode });
        this.deps.onModeChange?.(mode);
        this.deps.channels.punni.info(`Mode → ${mode}`);
    }

    async dispatch(msg: WebviewMessage): Promise<void> {
        switch (msg.type) {
            case 'ready':
                this.deps.postMessage({ type: 'modeChanged', mode: this.currentMode });
                break;

            case 'setMode':
                this.setMode(msg.mode);
                break;

            case 'cancelStream':
                this.abort?.abort();
                break;

            case 'sendMessage':
                // attachments are resolved by extension.ts before calling sendMessage()
                await this.sendMessage(msg.text);
                break;

            case 'toolPermissionResponse': {
                const resolve = this.pendingPermissions.get(msg.requestId);
                if (resolve) {
                    this.pendingPermissions.delete(msg.requestId);
                    resolve(msg.decision);
                }
                break;
            }

            case 'stopLoopAgent':
                this.stopLoopAgent();
                break;
        }
    }

    /**
     * Public entry point for sending a chat message with optional attachments.
     * Called by extension.ts after it resolves attachment IDs to StoredAttachment objects.
     */
    async sendMessage(text: string, attachments?: StoredAttachment[]): Promise<void> {
        return this.handleSend(text, attachments);
    }

    // ── Loop Agent lifecycle ──────────────────────────────────────────────────

    /**
     * Start the Loop Agent for the given task file.
     * No-ops if the loop is already running.
     */
    async startLoopAgent(taskFilePath: string): Promise<void> {
        const { deps } = this;

        if (this._loopArmed) {
            deps.channels.loopAgent.warn('[Loop] Already armed — ignoring duplicate start.');
            return;
        }

        if (!deps.workspaceRoot) {
            deps.channels.loopAgent.warn('[Loop] No workspace root — cannot start.');
            return;
        }

        this._loopArmed = true;
        this.loopAbort = new AbortController();
        this.setMode('loopAgent');
        deps.onLoopAgentStateChange?.(true);

        const sandbox = new Sandbox(deps.workspaceRoot);
        const toolRuntime = new ToolRuntime({
            sandbox,
            permissions: this.permissions,
            channels: deps.channels,
            workspaceRoot: deps.workspaceRoot,
            retriever: deps.retriever,
            settings: deps.settings,
            onToolStart: (call) => {
                deps.channels.loopAgent.info(
                    `[Loop] → ${call.name}(${JSON.stringify(call.arguments).slice(0, 100)})`
                );
                deps.postMessage({ type: 'loopAgentLog', entry: `→ ${call.name}` });
            },
            onToolEnd: (result) => {
                deps.channels.loopAgent.info(
                    `[Loop] ← ${result.toolName} ${result.isError ? 'ERROR' : 'OK'}`
                );
            },
        });

        // Run in background so command handler returns immediately.
        void runLoopAgentMode({
            taskFilePath,
            signal: this.loopAbort.signal,
            provider: deps.provider,
            retriever: deps.retriever,
            channels: deps.channels,
            settings: deps.settings,
            toolRuntime,
            postMessage: deps.postMessage,
            storagePath: deps.globalStoragePath,
        }).finally(() => {
            this._loopArmed = false;
            this.loopAbort = undefined;
            deps.onLoopAgentStateChange?.(false);
        });
    }

    /** Stop the running Loop Agent (disarms bypass). */
    stopLoopAgent(): void {
        if (!this._loopArmed) return;
        this.loopAbort?.abort();
        this._loopArmed = false;
        this.loopAbort = undefined;
        this.deps.onLoopAgentStateChange?.(false);
        this.deps.channels.loopAgent.info('[Loop] Stopped by user.');
        this.deps.postMessage({
            type: 'loopAgentPaused',
            reason: 'Stopped by user.',
            iteration: 0,
        });
    }

    // ── Disarm on workspace change / deactivation ─────────────────────────────

    /** Call this from the extension's deactivate() and on workspace change. */
    disarm(): void {
        this.loopAbort?.abort();
        this._loopArmed = false;
        this.loopAbort = undefined;
    }

    // ── Private ───────────────────────────────────────────────────────────────

    private async handleSend(text: string, attachments?: StoredAttachment[]): Promise<void> {
        this.abort?.abort();
        this.abort = new AbortController();
        const { signal } = this.abort;

        const messageId = globalThis.crypto.randomUUID();

        // Fast path for pure greeting messages.
        // This keeps basic greetings responsive even when local models are cold/slow.
        const instantGreeting = getInstantGreetingReply(text);
        if (instantGreeting) {
            this.deps.postMessage({ type: 'streamDelta', messageId, delta: instantGreeting });
            this.deps.postMessage({ type: 'streamEnd', messageId, citations: [] });
            return;
        }

        try {
            switch (this.currentMode) {
                case 'ask':
                    await runAskMode({
                        query: text,
                        messageId,
                        signal,
                        attachments,
                        ...this.deps,
                    });
                    break;

                case 'agent':
                    await this.runAgent(text, messageId, signal, attachments);
                    break;

                case 'plan':
                    await runPlanMode({
                        query: text,
                        messageId,
                        signal,
                        ...this.deps,
                    });
                    break;

                case 'loopAgent':
                    // In Loop mode the chat input is not used for task execution.
                    // Sending a message while the loop is armed shows a hint.
                    this.deps.postMessage({
                        type: 'streamError',
                        messageId,
                        error: this._loopArmed
                            ? 'Loop Agent is running. Use "Punni: Stop Loop Agent" to stop it.'
                            : 'Use "Punni: Start Loop Agent" command to arm the Loop Agent.',
                    });
                    break;

                default:
                    this.deps.postMessage({
                        type: 'streamError',
                        messageId,
                        error: `Mode '${this.currentMode}' is not yet implemented.`,
                    });
            }
        } catch (err) {
            if ((err as Error)?.name === 'AbortError') return;
            this.deps.postMessage({
                type: 'streamError',
                messageId,
                error: String(err),
            });
        }
    }

    private async runAgent(
        query: string,
        messageId: string,
        signal: AbortSignal,
        attachments?: StoredAttachment[]
    ): Promise<void> {
        const { deps, permissions } = this;

        if (!deps.workspaceRoot) {
            deps.postMessage({
                type: 'streamError',
                messageId,
                error: 'Agent mode requires an open workspace.',
            });
            return;
        }

        const sandbox = new Sandbox(deps.workspaceRoot);

        const toolRuntime = new ToolRuntime({
            sandbox,
            permissions,
            channels: deps.channels,
            workspaceRoot: deps.workspaceRoot,
            retriever: deps.retriever,
            settings: deps.settings,
            onToolStart: (call) => {
                deps.channels.agent.info(
                    `[Agent] → ${call.name}(${JSON.stringify(call.arguments).slice(0, 100)})`
                );
            },
            onToolEnd: (result) => {
                deps.channels.agent.info(
                    `[Agent] ← ${result.toolName} ${result.isError ? 'ERROR' : 'OK'}`
                );
            },
        });

        await runAgentMode({
            query,
            messageId,
            signal,
            provider: deps.provider,
            retriever: deps.retriever,
            channels: deps.channels,
            settings: deps.settings,
            toolRuntime,
            postMessage: deps.postMessage,
            attachments,
        });
    }
}

function getInstantGreetingReply(input: string): string | undefined {
    const text = input.trim();
    if (!text) return undefined;

    const normalized = text.toLowerCase().replace(/\s+/g, ' ');
    const isThaiGreeting =
        /^(สวัสดี|หวัดดี|ดีจ้า|ดีครับ|ดีค่ะ|โย่|hi|hello|hey|yo|hola|bonjour|konnichiwa|ohayo)[!,.?\s]*$/i.test(
            normalized
        );

    if (!isThaiGreeting) return undefined;

    if (/[\u0E00-\u0E7F]/.test(text)) {
        return 'สวัสดีค่ะ หนูพร้อมช่วยตรวจโค้ด วิเคราะห์ปัญหา และแก้บั๊กให้พี่ทันทีนะคะ';
    }

    return 'Hi! I am ready to help with your codebase, debugging, and implementation tasks.';
}
