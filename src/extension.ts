import * as vscode from 'vscode';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { initChannels, type Channels } from './logging/channels.js';
import { getSettings } from './config/Settings.js';
import { OllamaProvider } from './providers/ollama/OllamaProvider.js';
import { InMemoryStore } from './stores/memory/InMemoryStore.js';
import { QdrantStore, DimMismatchError } from './stores/qdrant/QdrantStore.js';
import { Embedder } from './rag/Embedder.js';
import { Retriever } from './rag/Retriever.js';
import { Indexer, type IndexerStatus } from './rag/Indexer.js';
import { ModeRouter } from './modes/ModeRouter.js';
import { IgnoreFilter } from './util/ignore.js';
import { workspaceHash } from './util/hash.js';
import { planToMarkdown } from './modes/plan.js';
import type { WebviewMessage, PunniMode, AttachmentMeta, Plan } from './ui/rpc.js';
import type { VectorStore } from './stores/VectorStore.js';
import { SessionManager } from './ui/SessionManager.js';
import { SidebarProvider } from './ui/SidebarProvider.js';
import type { SidebarInMessage } from './ui/SidebarProvider.js';
import type { StoredAttachment } from './multimodal/AttachmentResolver.js';
import { classifyExtension, mimeFromExt } from './multimodal/AttachmentResolver.js';

// ── Module-level state ────────────────────────────────────────────────────────

let ch: Channels;
let provider: OllamaProvider;
let router: ModeRouter;
let store: VectorStore;
let retrieverRef: Retriever;
let indexer: Indexer | undefined;
let statusBar: vscode.StatusBarItem;
let indexStatusBar: vscode.StatusBarItem;
let currentDot: string = '○';
let currentStatusMode: PunniMode = 'ask';
let statusBarAnimationTimer: NodeJS.Timeout | undefined;
let statusBarAnimationFrame = 0;
let activeWorkspaceRoot: string | undefined;
let sessionManager: SessionManager;
let sidebarProvider: SidebarProvider;
let ctx: vscode.ExtensionContext;
let assistantBuffer = '';

const OLLAMA_INSTALL_PROMPT_KEY = 'punni.onboarding.ollama.installPrompted.v1';
const OLLAMA_NOMIC_EMBED_READY_KEY = 'punni.onboarding.ollama.nomicEmbedReady.v1';
const REQUIRED_EMBED_MODEL = 'nomic-embed-text';

// Attachments waiting to be consumed by the next sendMessage.
// Keyed by UUID; cleared when the message is dispatched.
const pendingAttachments = new Map<string, StoredAttachment>();

const MODE_LABELS: Record<PunniMode, string> = {
    ask: 'Ask',
    agent: 'Agent',
    plan: 'Plan',
    loopAgent: 'Loop',
};

const STATUS_BAR_ICON_FRAMES = ['◜', '◠', '◝', '◞', '◡', '◟'];

// ── Activation ────────────────────────────────────────────────────────────────

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    ctx = context;
    ch = initChannels(context.subscriptions);
    ch.punni.info('Punni activating…');

    const settings = getSettings();

    // LLM provider.
    provider = new OllamaProvider({
        url: settings.ollama.url,
        requestTimeoutMs: settings.ollama.requestTimeoutMs,
        keepAliveSec: settings.ollama.keepAliveSec,
    });

    const embedder = new Embedder(provider, settings.ollama.embeddingModel);

    // Vector store — Qdrant if configured, in-memory fallback otherwise.
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    activeWorkspaceRoot = workspaceRoot;
    store = await initializeVectorStore(context, settings, workspaceRoot);

    retrieverRef = new Retriever(store, embedder);
    const retriever = retrieverRef;

    // Status bars.
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = 'punni.openChat';
    context.subscriptions.push(statusBar);
    setStatusBar('ask', '○');
    statusBar.show();
    startStatusBarAnimation();
    context.subscriptions.push(new vscode.Disposable(stopStatusBarAnimation));
    context.subscriptions.push(
        vscode.window.onDidChangeActiveColorTheme(() => {
            statusBar.text = formatStatusBarText(currentStatusMode, currentDot);
        })
    );

    indexStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    indexStatusBar.command = 'punni.showIndexStats';
    context.subscriptions.push(indexStatusBar);

    // Session manager.
    sessionManager = new SessionManager(context.workspaceState);

    // Sidebar panel.
    sidebarProvider = new SidebarProvider((msg) => void handleSidebarMessage(msg));
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, sidebarProvider)
    );

    // Health probe.
    void probeHealth();
    void ensureOllamaInstalledOnStartup(context);
    void ensureNomicEmbedModelOnStartup(context, settings);
    void reportInstalledOllamaModelsOnStartup();

    // Mode router (postMessage wired up per-panel in openChat).
    router = new ModeRouter({
        provider,
        retriever,
        channels: ch,
        settings,
        workspaceState: context.workspaceState,
        workspaceRoot,
        globalStoragePath: context.globalStorageUri?.fsPath,
        postMessage: () => {
            /* overridden when panel opens */
        },
        onLoopAgentStateChange: (armed) => updateLoopAgentBadge(armed),
        onModeChange: (mode) => setStatusBar(mode, currentDot),
    });

    // Indexer — only when a workspace is open.
    if (workspaceRoot) {
        const ignoreFilter = new IgnoreFilter({
            workspaceRoot,
            extraPatterns: settings.indexer.extraIgnore,
        });

        const collectionName =
            store.id === 'qdrant'
                ? `${settings.qdrant.collectionPrefix}-${workspaceHash(workspaceRoot)}`
                : 'default';

        indexer = new Indexer({
            store,
            embedder,
            channels: ch,
            workspaceRoot,
            collectionOpts: {
                name: collectionName,
                dimensions: 0, // resolved lazily via probe in startIndexer()
                distance: settings.qdrant.distance,
            },
            ignoreFilter,
            chunkOpts: {
                chunkSize: settings.rag.chunkSize,
                overlap: settings.rag.chunkOverlap,
            },
            debounceMs: settings.indexer.debounceMs,
            maxConcurrency: settings.indexer.maxConcurrency,
            onProgress: (status) => updateIndexStatusBar(status),
        });

        void startIndexer(context);
    }

    // Commands.
    const cmds: Array<[string, () => unknown]> = [
        ['punni.openChat', () => openLegacyChat(context)],
        ['punni.openLegacyChat', () => openLegacyChat(context)],
        ['punni.setMode.ask', () => router.setMode('ask')],
        ['punni.setMode.agent', () => router.setMode('agent')],
        ['punni.setMode.plan', () => router.setMode('plan')],
        ['punni.loopAgent.start', () => void startLoopAgent(context)],
        ['punni.loopAgent.stop', () => router.stopLoopAgent()],
        ['punni.rebuildIndex', () => void rebuildIndex()],
        ['punni.showIndexStats', () => showIndexStats()],
        ['punni.showOllamaModels', () => void showOllamaModelsCommand()],
        [
            'punni.openSettings',
            () => {
                void vscode.commands.executeCommand('punni.sidebar.focus');
                setTimeout(
                    () => sidebarProvider?.post({ type: 'switchTab', tab: 'settings' }),
                    250
                );
            },
        ],
        ['punni.newSession', () => newSession()],
    ];

    for (const [id, handler] of cmds) {
        context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    }

    async function initializeVectorStore(
        context: vscode.ExtensionContext,
        settings: ReturnType<typeof getSettings>,
        workspaceRoot: string | undefined
    ): Promise<VectorStore> {
        const fallbackStore = createFallbackStore(context, settings);

        if (!workspaceRoot || !settings.qdrant.url) {
            if (!settings.qdrant.url) {
                ch.punni.info('Qdrant URL not configured — using in-memory fallback store.');
            }
            return fallbackStore;
        }

        const qdrantStore = new QdrantStore({
            url: settings.qdrant.url,
            apiKey: settings.qdrant.apiKey || undefined,
            collectionPrefix: settings.qdrant.collectionPrefix,
        });
        const health = await qdrantStore.healthCheck();

        if (health.ok) {
            ch.punni.info(`Using Qdrant at ${settings.qdrant.url}.`);
            return qdrantStore;
        }

        ch.punni.warn(
            `Qdrant unreachable at ${settings.qdrant.url}; falling back to in-memory store. ${health.message ?? ''}`.trim()
        );
        return fallbackStore;
    }

    function createFallbackStore(
        context: vscode.ExtensionContext,
        settings: ReturnType<typeof getSettings>
    ): VectorStore {
        return new InMemoryStore({
            maxChunks: settings.rag.fallback.maxChunks,
            weights: { cosine: 0.7, bm25: 0.3, rg: 0.0 },
            persistenceDir: context.globalStorageUri
                ? vscode.Uri.joinPath(context.globalStorageUri, 'fallback').fsPath
                : undefined,
        });
    }
    ch.punni.info('Punni activated.');
}

export function deactivate(): void {
    stopStatusBarAnimation();
    router?.disarm();
    indexer?.stop();
    ch?.punni.info('Punni deactivated.');
}

// ── Indexer lifecycle ─────────────────────────────────────────────────────────

async function startIndexer(_context: vscode.ExtensionContext): Promise<void> {
    if (!indexer) return;
    try {
        // Indexer probes dimension itself if collectionOpts.dimensions === 0.
        await indexer.start();
    } catch (e) {
        if (e instanceof DimMismatchError) {
            ch.indexing.warn(e.message);
            const choice = await vscode.window.showWarningMessage(
                `Punni: ${e.message}`,
                'Rebuild Index',
                'Dismiss'
            );
            if (choice === 'Rebuild Index') {
                await rebuildIndex();
            }
        } else {
            ch.indexing.error(`Indexer failed to start: ${e}`);
            updateIndexStatusBar({ state: 'error', message: String(e) });
        }
    }
}

async function rebuildIndex(): Promise<void> {
    if (!indexer) {
        void vscode.window.showInformationMessage('Punni: No workspace open — nothing to rebuild.');
        return;
    }
    try {
        await indexer.rebuild();
        void vscode.window.showInformationMessage('Punni: Index rebuilt successfully.');
    } catch (e) {
        ch.indexing.error(`Rebuild failed: ${e}`);
        void vscode.window.showErrorMessage(`Punni: Rebuild failed — ${e}`);
    }
}

// ── Status bar ────────────────────────────────────────────────────────────────

function setStatusBar(mode: PunniMode, dot: string): void {
    currentStatusMode = mode;
    currentDot = dot;
    statusBar.text = formatStatusBarText(mode, dot);
    statusBar.tooltip = `Punni — ${MODE_LABELS[mode]} mode  (${
        dot === '●' ? 'Ollama reachable' : dot === '○' ? 'checking Ollama…' : 'Ollama unreachable'
    })`;
}

function shouldUseDarkGlyphForTheme(): boolean {
    const kind = vscode.window.activeColorTheme.kind;
    if (kind === vscode.ColorThemeKind.Dark) {
        return true;
    }
    if (kind !== vscode.ColorThemeKind.Light) {
        return false;
    }
    const themeName =
        vscode.workspace.getConfiguration('workbench').get<string>('colorTheme') ?? '';
    return /(visual studio|light\+|quiet light)/i.test(themeName);
}

function getStatusBarIconId(): string {
    return shouldUseDarkGlyphForTheme() ? 'punni-logo-dark' : 'punni-logo-light';
}

function formatStatusBarText(mode: PunniMode, dot: string): string {
    const frame = STATUS_BAR_ICON_FRAMES[statusBarAnimationFrame % STATUS_BAR_ICON_FRAMES.length];
    return `${frame} $(${getStatusBarIconId()}) ${MODE_LABELS[mode]} ${dot}`;
}

function startStatusBarAnimation(): void {
    if (statusBarAnimationTimer) return;
    statusBarAnimationTimer = setInterval(() => {
        if (!statusBar) return;
        statusBarAnimationFrame = (statusBarAnimationFrame + 1) % STATUS_BAR_ICON_FRAMES.length;
        statusBar.text = formatStatusBarText(currentStatusMode, currentDot);
    }, 250);
}

function stopStatusBarAnimation(): void {
    if (!statusBarAnimationTimer) return;
    clearInterval(statusBarAnimationTimer);
    statusBarAnimationTimer = undefined;
}

function updateIndexStatusBar(status: IndexerStatus): void {
    switch (status.state) {
        case 'indexing':
            indexStatusBar.text = `$(sync~spin) Indexing (${status.done} / ${status.total})`;
            indexStatusBar.tooltip = 'Punni is indexing your workspace…';
            indexStatusBar.show();
            break;
        case 'idle':
            if (status.chunks > 0) {
                indexStatusBar.text = `$(database) Indexed ${status.chunks} chunks`;
                indexStatusBar.tooltip = 'Punni index ready. Click for stats.';
                indexStatusBar.show();
            } else {
                indexStatusBar.hide();
            }
            break;
        case 'paused':
            indexStatusBar.text = `$(warning) Indexer Paused`;
            indexStatusBar.tooltip = `Punni indexer paused: ${status.reason}`;
            indexStatusBar.show();
            break;
        case 'error':
            indexStatusBar.text = `$(error) Index Error`;
            indexStatusBar.tooltip = `Punni indexer error: ${status.message}`;
            indexStatusBar.show();
            break;
    }
    // Mirror to sidebar Stats tab.
    sidebarProvider?.post({
        type: 'indexStatsUpdated',
        storeId: store?.id ?? 'unknown',
        chunks: status.state === 'idle' ? status.chunks : (indexer?.totalChunks ?? 0),
        files: indexer?.getManifestSummary()?.length ?? 0,
        state: status.state,
    });
}

async function probeHealth(): Promise<void> {
    const status = await provider.healthCheck();
    const dot = status.ok ? '●' : '⊘';
    currentDot = dot;
    setStatusBar(router?.mode ?? 'ask', dot);
    if (status.ok) {
        ch.punni.info(`Ollama healthy (${status.latencyMs ?? '?'} ms)`);
    } else {
        ch.punni.warn(`Ollama unreachable: ${status.message ?? 'unknown error'}`);
    }
    if (chatPanel) {
        void chatPanel.webview.postMessage({
            type: 'ollamaStatus',
            ok: status.ok,
            message: status.message,
            latencyMs: status.latencyMs,
        });
    }
}

async function ensureOllamaInstalledOnStartup(context: vscode.ExtensionContext): Promise<void> {
    // Show install guidance only once unless the user chooses to revisit settings.
    const alreadyPrompted = context.globalState.get<boolean>(OLLAMA_INSTALL_PROMPT_KEY, false);
    if (alreadyPrompted) return;

    // If Ollama API is already reachable, treat setup as complete.
    const health = await provider.healthCheck();
    if (health.ok) {
        await context.globalState.update(OLLAMA_INSTALL_PROMPT_KEY, true);
        return;
    }

    const hasBinary = await hasOllamaBinary();
    if (hasBinary) {
        ch.punni.info('Ollama binary found on PATH, but API is currently unreachable.');
        return;
    }

    const choice = await vscode.window.showWarningMessage(
        'Punni requires Ollama, but it is not installed on this machine. Install Ollama to use chat and indexing features.',
        'Install Ollama',
        'Later',
        "Don't ask again"
    );

    if (choice === 'Install Ollama') {
        const url = getOllamaInstallUrl(process.platform);
        await vscode.env.openExternal(vscode.Uri.parse(url));
        await context.globalState.update(OLLAMA_INSTALL_PROMPT_KEY, true);
        return;
    }

    if (choice === "Don't ask again") {
        await context.globalState.update(OLLAMA_INSTALL_PROMPT_KEY, true);
    }
}

async function ensureNomicEmbedModelOnStartup(
    context: vscode.ExtensionContext,
    settings: ReturnType<typeof getSettings>
): Promise<void> {
    const alreadyReady = context.globalState.get<boolean>(OLLAMA_NOMIC_EMBED_READY_KEY, false);
    if (alreadyReady) return;

    const health = await provider.healthCheck();
    if (!health.ok) return;

    try {
        const embedModels = await provider.listEmbeddingModels();
        if (embedModels.some((m) => isSameModelTag(m.id, REQUIRED_EMBED_MODEL))) {
            await context.globalState.update(OLLAMA_NOMIC_EMBED_READY_KEY, true);
            return;
        }
    } catch (err) {
        ch.punni.warn(`Unable to list Ollama embedding models: ${String(err)}`);
        return;
    }

    ch.punni.info(
        `Embedding model "${REQUIRED_EMBED_MODEL}" not found. Pulling from Ollama registry...`
    );

    const pull = await pullOllamaModel({
        ollamaUrl: settings.ollama.url,
        model: REQUIRED_EMBED_MODEL,
        timeoutMs: Math.max(settings.ollama.requestTimeoutMs, 15 * 60_000),
    });

    if (!pull.ok) {
        ch.punni.warn(`Failed to pull "${REQUIRED_EMBED_MODEL}": ${pull.message}`);
        return;
    }

    await context.globalState.update(OLLAMA_NOMIC_EMBED_READY_KEY, true);
    ch.punni.info(`Pulled "${REQUIRED_EMBED_MODEL}" successfully.`);
}

function getOllamaInstallUrl(platform: NodeJS.Platform): string {
    switch (platform) {
        case 'darwin':
            return 'https://ollama.com/download/mac';
        case 'win32':
            return 'https://ollama.com/download/windows';
        case 'linux':
            return 'https://ollama.com/download/linux';
        default:
            return 'https://ollama.com/download';
    }
}

async function hasOllamaBinary(): Promise<boolean> {
    const command = process.platform === 'win32' ? 'where' : 'which';
    const args = process.platform === 'win32' ? ['ollama.exe'] : ['ollama'];

    return new Promise((resolve) => {
        let settled = false;
        const done = (result: boolean) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };

        const child = cp.spawn(command, args, { stdio: 'ignore' });
        const timer = setTimeout(() => {
            child.kill();
            done(false);
        }, 3000);

        child.on('error', () => {
            clearTimeout(timer);
            done(false);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            done(code === 0);
        });
    });
}

function isSameModelTag(foundModel: string, targetModel: string): boolean {
    const found = foundModel.trim().toLowerCase();
    const target = targetModel.trim().toLowerCase();
    return found === target || found.startsWith(`${target}:`);
}

async function pullOllamaModel(params: {
    ollamaUrl: string;
    model: string;
    timeoutMs: number;
}): Promise<{ ok: boolean; message: string }> {
    const { ollamaUrl, model, timeoutMs } = params;
    const base = ollamaUrl.replace(/\/$/, '');
    const url = `${base}/api/pull`;

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, stream: false }),
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
            const text = await response.text();
            return {
                ok: false,
                message: `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
            };
        }

        let body: { error?: string } = {};
        try {
            body = (await response.json()) as { error?: string };
        } catch {
            // Ollama may return non-JSON in some edge builds; treat HTTP 200 as success.
        }

        if (body.error) {
            return { ok: false, message: body.error };
        }

        return { ok: true, message: 'ok' };
    } catch (err) {
        return { ok: false, message: String(err) };
    }
}

interface OllamaModelSnapshot {
    chat: string[];
    embedding: string[];
}

async function listInstalledOllamaModels(): Promise<OllamaModelSnapshot> {
    const [chatModels, embeddingModels] = await Promise.all([
        provider.listChatModels(),
        provider.listEmbeddingModels(),
    ]);

    return {
        chat: chatModels.map((m) => m.id).sort((a, b) => a.localeCompare(b)),
        embedding: embeddingModels.map((m) => m.id).sort((a, b) => a.localeCompare(b)),
    };
}

async function reportInstalledOllamaModelsOnStartup(): Promise<void> {
    const health = await provider.healthCheck();
    if (!health.ok) return;

    try {
        const models = await listInstalledOllamaModels();
        ch.punni.info(
            `Ollama models detected: ${models.chat.length} chat, ${models.embedding.length} embedding.`
        );
    } catch (err) {
        ch.punni.warn(`Unable to inspect Ollama model list on startup: ${String(err)}`);
    }
}

async function showOllamaModelsCommand(): Promise<void> {
    const health = await provider.healthCheck();
    if (!health.ok) {
        void vscode.window.showWarningMessage(
            `Punni: Ollama is unreachable (${health.message ?? 'unknown error'}).`
        );
        return;
    }

    try {
        const models = await listInstalledOllamaModels();

        ch.punni.info('Installed Ollama chat models:');
        if (models.chat.length === 0) {
            ch.punni.info('  (none)');
        } else {
            for (const model of models.chat) ch.punni.info(`  - ${model}`);
        }

        ch.punni.info('Installed Ollama embedding models:');
        if (models.embedding.length === 0) {
            ch.punni.info('  (none)');
        } else {
            for (const model of models.embedding) ch.punni.info(`  - ${model}`);
        }

        ch.punni.show(true);

        void vscode.window.showInformationMessage(
            `Punni: found ${models.chat.length} chat and ${models.embedding.length} embedding models in Ollama.`
        );
    } catch (err) {
        void vscode.window.showErrorMessage(`Punni: failed to list Ollama models — ${String(err)}`);
    }
}

// ── Session management ────────────────────────────────────────────────────────

function broadcastSessionsUpdate(): void {
    sidebarProvider?.post({
        type: 'sessionsUpdated',
        sessions: sessionManager.all,
        activeSessionId: sessionManager.activeId ?? '',
    });
}

function newSession(): void {
    const session = sessionManager.create();
    assistantBuffer = '';
    broadcastSessionsUpdate();
    if (!chatPanel) {
        openLegacyChat(ctx);
    } else {
        void chatPanel.webview.postMessage({ type: 'loadSession', session });
        router?.setMode(session.mode);
    }
}

function switchToSession(sessionId: string): void {
    const session = sessionManager.switch(sessionId);
    if (!session) return;
    assistantBuffer = '';
    broadcastSessionsUpdate();
    if (!chatPanel) {
        openLegacyChat(ctx);
    } else {
        void chatPanel.webview.postMessage({ type: 'loadSession', session });
        router?.setMode(session.mode);
    }
}

async function handleSidebarMessage(msg: SidebarInMessage): Promise<void> {
    switch (msg.type) {
        case 'sidebarReady': {
            const s = getSettings();
            const modelLists = await safeListOllamaModelNames(s.ollama.url, 5000);
            sidebarProvider.post({
                type: 'settingsLoaded',
                ollamaUrl: s.ollama.url,
                chatModel: s.ollama.chatModel,
                embedModel: s.ollama.embeddingModel,
                qdrantUrl: s.qdrant.url,
                qdrantApiKey: s.qdrant.apiKey,
                chatModels: modelLists.chat,
                embedModels: modelLists.embedding,
            });
            broadcastSessionsUpdate();
            sidebarProvider.post({
                type: 'indexStatsUpdated',
                storeId: store?.id ?? 'unknown',
                chunks: indexer?.totalChunks ?? 0,
                files: indexer?.getManifestSummary()?.length ?? 0,
                state: 'idle',
            });
            break;
        }
        case 'newSession':
            newSession();
            break;
        case 'switchSession':
            switchToSession(msg.sessionId);
            break;
        case 'deleteSession': {
            sessionManager.delete(msg.sessionId);
            assistantBuffer = '';
            broadcastSessionsUpdate();
            const active = sessionManager.active;
            if (active && chatPanel) {
                void chatPanel.webview.postMessage({ type: 'loadSession', session: active });
                router?.setMode(active.mode);
            } else if (!chatPanel) {
                openLegacyChat(ctx);
            }
            break;
        }
        case 'renameSession':
            sessionManager.rename(msg.sessionId, msg.name);
            broadcastSessionsUpdate();
            break;
        case 'sidebarTestOllama': {
            const tp = new OllamaProvider({
                url: msg.url,
                requestTimeoutMs: 5000,
                keepAliveSec: 0,
            });
            const st = await tp.healthCheck();
            sidebarProvider.post({
                type: 'sidebarTestResult',
                target: 'ollama',
                ok: st.ok,
                message: st.ok
                    ? `Connected (${st.latencyMs ?? '?'} ms)`
                    : (st.message ?? 'Unreachable'),
            });
            if (st.ok) {
                const modelLists = await safeListOllamaModelNames(msg.url, 5000);
                sidebarProvider.post({
                    type: 'ollamaModelsLoaded',
                    chatModels: modelLists.chat,
                    embedModels: modelLists.embedding,
                });
            }
            break;
        }
        case 'sidebarRefreshOllamaModels': {
            const modelLists = await safeListOllamaModelNames(msg.url, 5000);
            sidebarProvider.post({
                type: 'ollamaModelsLoaded',
                chatModels: modelLists.chat,
                embedModels: modelLists.embedding,
            });
            sidebarProvider.post({
                type: 'sidebarTestResult',
                target: 'ollama',
                ok: modelLists.chat.length > 0 || modelLists.embedding.length > 0,
                message: `Loaded ${modelLists.chat.length} chat and ${modelLists.embedding.length} embedding model(s).`,
            });
            break;
        }
        case 'sidebarTestQdrant': {
            if (!msg.url) {
                sidebarProvider.post({
                    type: 'sidebarTestResult',
                    target: 'qdrant',
                    ok: false,
                    message: 'No URL (using in-memory store)',
                });
                break;
            }
            try {
                const res = await fetch(`${msg.url}/healthz`, {
                    signal: AbortSignal.timeout(5000),
                });
                sidebarProvider.post({
                    type: 'sidebarTestResult',
                    target: 'qdrant',
                    ok: res.ok,
                    message: res.ok ? 'Connected' : `HTTP ${res.status}`,
                });
            } catch (e) {
                sidebarProvider.post({
                    type: 'sidebarTestResult',
                    target: 'qdrant',
                    ok: false,
                    message: String(e),
                });
            }
            break;
        }
        case 'sidebarSettingsSave': {
            try {
                const cfg = vscode.workspace.getConfiguration('punni');
                await cfg.update('ollama.url', msg.ollamaUrl, vscode.ConfigurationTarget.Global);
                await cfg.update(
                    'ollama.chatModel',
                    msg.chatModel,
                    vscode.ConfigurationTarget.Global
                );
                await cfg.update(
                    'ollama.embeddingModel',
                    msg.embeddingModel,
                    vscode.ConfigurationTarget.Global
                );
                await cfg.update('qdrant.url', msg.qdrantUrl, vscode.ConfigurationTarget.Global);
                await cfg.update(
                    'qdrant.apiKey',
                    msg.qdrantApiKey,
                    vscode.ConfigurationTarget.Global
                );
                sidebarProvider.post({ type: 'sidebarSaveResult', ok: true });
            } catch (e) {
                sidebarProvider.post({ type: 'sidebarSaveResult', ok: false, message: String(e) });
            }
            break;
        }
    }
}

// ── Chat panel ────────────────────────────────────────────────────────────────

let chatPanel: vscode.WebviewPanel | undefined;
let settingsPanel: vscode.WebviewPanel | undefined;

function openLegacyChat(context: vscode.ExtensionContext): void {
    if (chatPanel) {
        chatPanel.reveal();
        return;
    }

    const settings = getSettings();

    chatPanel = vscode.window.createWebviewPanel('punni.chat', 'Punni', vscode.ViewColumn.Beside, {
        enableScripts: true,
        retainContextWhenHidden: true,
    });

    const iconUri = chatPanel.webview.asWebviewUri(
        vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'icon.svg')
    );
    const agentIconUris = {
        support: chatPanel.webview
            .asWebviewUri(
                vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'support.svg')
            )
            .toString(),
        explore: chatPanel.webview
            .asWebviewUri(
                vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'explore.svg')
            )
            .toString(),
        analyze: chatPanel.webview
            .asWebviewUri(
                vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'analyze.svg')
            )
            .toString(),
        architecture: chatPanel.webview
            .asWebviewUri(
                vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'architecture.svg')
            )
            .toString(),
        plan: chatPanel.webview
            .asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'plan.svg'))
            .toString(),
        coding: chatPanel.webview
            .asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'coding.svg'))
            .toString(),
        test: chatPanel.webview
            .asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'test.svg'))
            .toString(),
    };

    chatPanel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icons', 'icon.svg');

    chatPanel.webview.html = chatWebviewHtml(iconUri.toString(), agentIconUris);

    assistantBuffer = '';

    // Wire router → webview.
    router = new ModeRouter({
        provider,
        retriever: retrieverRef,
        channels: ch,
        settings,
        workspaceState: context.workspaceState,
        workspaceRoot: activeWorkspaceRoot,
        globalStoragePath: context.globalStorageUri?.fsPath,
        postMessage: (msg) => {
            // Track assistant response for session history.
            if (msg.type === 'streamDelta') {
                assistantBuffer += msg.delta;
            } else if (msg.type === 'streamEnd') {
                if (assistantBuffer) {
                    sessionManager.appendMessage({
                        role: 'assistant',
                        content: assistantBuffer,
                        timestamp: Date.now(),
                    });
                    assistantBuffer = '';
                    broadcastSessionsUpdate();
                }
            } else if (msg.type === 'streamError') {
                assistantBuffer = '';
            } else if (msg.type === 'modeChanged') {
                sessionManager.setMode(msg.mode);
                broadcastSessionsUpdate();
            }
            if (chatPanel) void chatPanel.webview.postMessage(msg);
        },
        onLoopAgentStateChange: (armed) => updateLoopAgentBadge(armed),
        onModeChange: (mode) => setStatusBar(mode, currentDot),
    });

    // Webview → extension messages.
    chatPanel.webview.onDidReceiveMessage(
        (msg: WebviewMessage) => {
            // ── Session tracking ──────────────────────────────────────────────
            if (msg.type === 'ready') {
                const session = sessionManager.active;
                if (session && session.messages.length > 0) {
                    void chatPanel?.webview.postMessage({ type: 'loadSession', session });
                }
            }
            if (msg.type === 'sendMessage') {
                sessionManager.appendMessage({
                    role: 'user',
                    content: msg.text,
                    timestamp: Date.now(),
                });
                broadcastSessionsUpdate();
                // Resolve attachment IDs → StoredAttachment before routing.
                const atts = (msg.attachmentIds ?? [])
                    .map((id) => pendingAttachments.get(id))
                    .filter((a): a is StoredAttachment => a !== undefined);
                for (const id of msg.attachmentIds ?? []) pendingAttachments.delete(id);

                void router.sendMessage(msg.text, atts.length > 0 ? atts : undefined);
                return;
            }
            // ── Attachment messages ───────────────────────────────────────────
            if (msg.type === 'openAttachmentPicker') {
                void openAttachmentPicker();
                return;
            }
            if (msg.type === 'pasteAttachment') {
                // Webview already updated its strip; we only need to store the data.
                // Use the ID the webview generated so both sides share the same key.
                // Robust data-URL split: always take everything after the first comma,
                // regardless of the declared mime type (the declared type and the
                // actual dataUrl prefix may disagree for some clipboard sources).
                const commaIdx = msg.dataUrl.indexOf(',');
                const b64 = commaIdx >= 0 ? msg.dataUrl.slice(commaIdx + 1) : msg.dataUrl;
                const buf = Buffer.from(b64, 'base64');
                const kind = msg.mimeType.startsWith('image/')
                    ? ('image' as const)
                    : ('text' as const);
                ch.punni.info(
                    `[paste] id=${msg.id} mime=${msg.mimeType} dataUrl=${msg.dataUrl.length}B → buf=${buf.length}B`
                );
                pendingAttachments.set(msg.id, {
                    id: msg.id,
                    name: msg.name,
                    kind,
                    mimeType: msg.mimeType,
                    data: buf,
                });
                return; // no round-trip reply needed
            }
            if (msg.type === 'removeAttachment') {
                pendingAttachments.delete(msg.id);
                return;
            }
            // ─────────────────────────────────────────────────────────────────
            if (msg.type === 'openCitation') {
                const uri = vscode.Uri.file(msg.filePath);
                const sel = new vscode.Range(msg.startLine, 0, msg.endLine, 0);
                void vscode.window.showTextDocument(uri, { selection: sel });
                return;
            }
            if (msg.type === 'savePlanAsMarkdown') {
                void savePlanMarkdown(msg.plan);
                return;
            }
            if (msg.type === 'stopLoopAgent') {
                router.stopLoopAgent();
                return;
            }
            if (msg.type === 'openSettings') {
                openSettings(context);
                return;
            }
            void router.dispatch(msg);
        },
        undefined,
        context.subscriptions
    );

    chatPanel.onDidDispose(
        () => {
            chatPanel = undefined;
            assistantBuffer = '';
        },
        undefined,
        context.subscriptions
    );

    // Send initial Ollama health status to the newly opened panel.
    void probeHealth();
}

// ── Index stats panel ─────────────────────────────────────────────────────────

function showIndexStats(): void {
    const panel = vscode.window.createWebviewPanel(
        'punni.indexStats',
        'Punni: Index Stats',
        vscode.ViewColumn.Active,
        { enableScripts: false }
    );

    const storeId = store?.id ?? 'unknown';
    const totalChunks = indexer?.totalChunks ?? 0;
    const fileSummary = indexer?.getManifestSummary() ?? [];
    const indexState = indexer ? 'Active' : 'No workspace';

    panel.webview.html = indexStatsHtml(storeId, totalChunks, fileSummary, indexState);
}

// ── Plan save ─────────────────────────────────────────────────────────────────

async function savePlanMarkdown(plan: Plan): Promise<void> {
    const defaultName =
        plan.title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 60) || 'plan';

    const defaultUri = activeWorkspaceRoot
        ? vscode.Uri.file(`${activeWorkspaceRoot}/${defaultName}.md`)
        : vscode.Uri.file(`${defaultName}.md`);

    const uri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { Markdown: ['md'] },
        title: 'Save Plan as Markdown',
    });
    if (!uri) return;

    const content = planToMarkdown(plan);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
    void vscode.window.showTextDocument(uri);
    ch.punni.info(`Plan saved to ${uri.fsPath}`);
}

// ── Loop Agent command ─────────────────────────────────────────────────────────

/** Key used to remember the last-chosen task file path per workspace. */
const LAST_TASK_FILE_KEY = 'punni.loopAgent.lastTaskFile';

async function startLoopAgent(context: vscode.ExtensionContext): Promise<void> {
    if (router.loopArmed) {
        void vscode.window.showWarningMessage(
            'Punni: Loop Agent is already running. Use "Punni: Stop Loop Agent" to stop it.'
        );
        return;
    }

    // File picker — filtered to *.md, remembers last choice.
    const lastPath = context.workspaceState.get<string>(LAST_TASK_FILE_KEY);
    const defaultUri = lastPath
        ? vscode.Uri.file(lastPath)
        : activeWorkspaceRoot
          ? vscode.Uri.file(activeWorkspaceRoot)
          : undefined;

    const uris = await vscode.window.showOpenDialog({
        defaultUri,
        canSelectMany: false,
        filters: { 'Markdown task files': ['md'] },
        title: 'Punni: Select Task File for Loop Agent',
        openLabel: 'Arm Loop Agent',
    });

    if (!uris || uris.length === 0) return;
    const taskFilePath = uris[0].fsPath;

    // Remember the choice.
    void context.workspaceState.update(LAST_TASK_FILE_KEY, taskFilePath);

    // Count pending tasks for the confirmation message.
    let taskCount = 0;
    try {
        const { parseTaskFile } = await import('./tasklist/Parser.js');
        const { progressSummary } = await import('./tasklist/Walker.js');
        const fs = await import('node:fs');
        const roots = parseTaskFile(fs.readFileSync(taskFilePath, 'utf-8'));
        const summary = progressSummary(roots);
        taskCount = summary.pending;
    } catch {
        /* show modal anyway */
    }

    // Blocking confirmation modal.
    const maxIter = getSettings().loopAgent.maxIterations;
    const perTask = getSettings().loopAgent.maxIterationsPerTask;
    const answer = await vscode.window.showWarningMessage(
        `Arm Loop Agent on "${vscode.workspace.asRelativePath(taskFilePath)}"?\n\n` +
            `${taskCount} pending task(s) · max ${maxIter} global / ${perTask} per-task iterations.\n\n` +
            `The agent will run autonomously with bypass-armed permissions. ` +
            `Always-deny rules and sandbox boundaries are still enforced.`,
        { modal: true },
        'Arm and Start'
    );
    if (answer !== 'Arm and Start') return;

    // Open the chat panel so the user can see progress.
    openLegacyChat(context);

    // Start the loop.
    void router.startLoopAgent(taskFilePath);
}

// ── Attachment file picker ────────────────────────────────────────────────────

async function openAttachmentPicker(): Promise<void> {
    const settings = getSettings();
    const maxImages = settings.vlm.maxImages;

    const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectMany: true,
        title: 'Punni: Attach files',
        filters: {
            Images: ['png', 'jpg', 'jpeg', 'gif', 'webp'],
            PDF: ['pdf'],
            'Text/Code': [
                'txt',
                'md',
                'ts',
                'tsx',
                'js',
                'jsx',
                'py',
                'rs',
                'go',
                'java',
                'json',
                'yaml',
                'yml',
                'toml',
                'css',
                'html',
                'xml',
                'sh',
            ],
        },
    });

    if (!uris || uris.length === 0) return;

    const added: AttachmentMeta[] = [];

    for (const uri of uris) {
        const ext = path.extname(uri.fsPath);
        const kind = classifyExtension(ext);

        // Enforce image cap.
        if (kind === 'image') {
            const currentImages = [...pendingAttachments.values()].filter(
                (a) => a.kind === 'image'
            ).length;
            if (currentImages >= maxImages) {
                void vscode.window.showWarningMessage(
                    `Punni: Maximum of ${maxImages} images per message reached.`
                );
                break;
            }
        }

        const rawData = await vscode.workspace.fs.readFile(uri);
        const buf = Buffer.from(rawData);
        const name = path.basename(uri.fsPath);
        const mime = mimeFromExt(ext);
        const id = globalThis.crypto.randomUUID();

        pendingAttachments.set(id, { id, name, kind, mimeType: mime, data: buf });
        ch.punni.info(`[picker] id=${id} name=${name} kind=${kind} buf=${buf.length}B`);

        const meta: AttachmentMeta = { id, name, kind };
        if (kind === 'image') {
            meta.thumbnailDataUrl = `data:${mime};base64,${buf.toString('base64')}`;
        }
        added.push(meta);
    }

    if (added.length > 0 && chatPanel) {
        void chatPanel.webview.postMessage({ type: 'attachmentsAdded', attachments: added });
    }
}

// ── Loop Agent status bar badge ────────────────────────────────────────────────

let loopAgentBadge: vscode.StatusBarItem | undefined;

function updateLoopAgentBadge(armed: boolean): void {
    if (armed) {
        if (!loopAgentBadge) {
            loopAgentBadge = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
            loopAgentBadge.command = 'punni.loopAgent.stop';
            loopAgentBadge.tooltip = 'Punni Loop Agent is running — click to stop';
        }
        loopAgentBadge.text = '$(sync~spin) Loop Armed';
        loopAgentBadge.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        loopAgentBadge.show();
        void vscode.commands.executeCommand('setContext', 'punni.loopAgent.active', true);
    } else {
        loopAgentBadge?.hide();
        void vscode.commands.executeCommand('setContext', 'punni.loopAgent.active', false);
    }
}

// ── Misc ──────────────────────────────────────────────────────────────────────

// ── Settings panel ────────────────────────────────────────────────────────────

function openSettings(context: vscode.ExtensionContext): void {
    if (settingsPanel) {
        settingsPanel.reveal();
        return;
    }

    settingsPanel = vscode.window.createWebviewPanel(
        'punni.settings',
        'Punni: Settings',
        vscode.ViewColumn.Active,
        { enableScripts: true }
    );

    const settings = getSettings();
    void populateSettingsHtml(settingsPanel, settings);

    settingsPanel.webview.onDidReceiveMessage(
        async (msg: {
            type: string;
            ollamaUrl?: string;
            chatModel?: string;
            embeddingModel?: string;
            qdrantUrl?: string;
            qdrantApiKey?: string;
            vlmModel?: string;
            url?: string;
        }) => {
            if (msg.type === 'settingsSave') {
                try {
                    const cfg = vscode.workspace.getConfiguration('punni');
                    await cfg.update(
                        'ollama.url',
                        msg.ollamaUrl,
                        vscode.ConfigurationTarget.Global
                    );
                    await cfg.update(
                        'ollama.chatModel',
                        msg.chatModel,
                        vscode.ConfigurationTarget.Global
                    );
                    await cfg.update(
                        'ollama.embeddingModel',
                        msg.embeddingModel,
                        vscode.ConfigurationTarget.Global
                    );
                    await cfg.update(
                        'qdrant.url',
                        msg.qdrantUrl,
                        vscode.ConfigurationTarget.Global
                    );
                    await cfg.update(
                        'qdrant.apiKey',
                        msg.qdrantApiKey,
                        vscode.ConfigurationTarget.Global
                    );
                    await cfg.update(
                        'vlm.model',
                        msg.vlmModel ?? '',
                        vscode.ConfigurationTarget.Global
                    );
                    // Refresh the panel HTML so displayed values match what was saved.
                    if (settingsPanel) {
                        void populateSettingsHtml(settingsPanel, getSettings());
                    }
                    void settingsPanel?.webview.postMessage({ type: 'saveResult', ok: true });
                } catch (e) {
                    void settingsPanel?.webview.postMessage({
                        type: 'saveResult',
                        ok: false,
                        message: String(e),
                    });
                }
                return;
            }
            if (msg.type === 'testOllama' && msg.url !== undefined) {
                const testProvider = new OllamaProvider({
                    url: msg.url,
                    requestTimeoutMs: 5000,
                    keepAliveSec: 0,
                });
                const status = await testProvider.healthCheck();
                void settingsPanel?.webview.postMessage({
                    type: 'testResult',
                    target: 'ollama',
                    ok: status.ok,
                    message: status.ok
                        ? `Connected (${status.latencyMs ?? '?'} ms)`
                        : (status.message ?? 'Unreachable'),
                });
                if (status.ok) {
                    const modelLists = await safeListOllamaModelNames(msg.url, 5000);
                    void settingsPanel?.webview.postMessage({
                        type: 'ollamaModelsLoaded',
                        chatModels: modelLists.chat,
                        embedModels: modelLists.embedding,
                    });
                }
                return;
            }
            if (msg.type === 'refreshOllamaModels' && msg.url !== undefined) {
                const modelLists = await safeListOllamaModelNames(msg.url, 5000);
                void settingsPanel?.webview.postMessage({
                    type: 'ollamaModelsLoaded',
                    chatModels: modelLists.chat,
                    embedModels: modelLists.embedding,
                });
                void settingsPanel?.webview.postMessage({
                    type: 'testResult',
                    target: 'ollama',
                    ok: modelLists.chat.length > 0 || modelLists.embedding.length > 0,
                    message: `Loaded ${modelLists.chat.length} chat and ${modelLists.embedding.length} embedding model(s).`,
                });
                return;
            }
            if (msg.type === 'testQdrant' && msg.url !== undefined) {
                if (!msg.url) {
                    void settingsPanel?.webview.postMessage({
                        type: 'testResult',
                        target: 'qdrant',
                        ok: false,
                        message: 'No URL configured (using in-memory store)',
                    });
                    return;
                }
                try {
                    const res = await fetch(`${msg.url}/healthz`, {
                        signal: AbortSignal.timeout(5000),
                    });
                    void settingsPanel?.webview.postMessage({
                        type: 'testResult',
                        target: 'qdrant',
                        ok: res.ok,
                        message: res.ok ? 'Connected' : `HTTP ${res.status}`,
                    });
                } catch (e) {
                    void settingsPanel?.webview.postMessage({
                        type: 'testResult',
                        target: 'qdrant',
                        ok: false,
                        message: String(e),
                    });
                }
            }
        },
        undefined,
        context.subscriptions
    );

    settingsPanel.onDidDispose(
        () => {
            settingsPanel = undefined;
        },
        undefined,
        context.subscriptions
    );
}

async function populateSettingsHtml(
    panel: vscode.WebviewPanel,
    settings: ReturnType<typeof getSettings>
): Promise<void> {
    const modelLists = await safeListOllamaModelNames(settings.ollama.url, 5000);
    panel.webview.html = settingsWebviewHtml(settings, modelLists);
}

function settingsWebviewHtml(
    s: ReturnType<typeof getSettings>,
    modelLists: { chat: string[]; embedding: string[] } = { chat: [], embedding: [] }
): string {
    const chatModelOptions = modelLists.chat
        .map((m) => `<option value="${escHtml(m)}">${escHtml(m)}</option>`)
        .join('');
    const embedModelOptions = modelLists.embedding
        .map((m) => `<option value="${escHtml(m)}">${escHtml(m)}</option>`)
        .join('');

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Punni Settings</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family);
    font-size:   var(--vscode-font-size);
    color:       var(--vscode-foreground);
    background:  var(--vscode-editor-background);
    padding:     24px 28px;
    max-width:   640px;
  }
  h2 { font-size: 1.15rem; margin-bottom: 20px; }
  h3 {
    font-size: 0.85rem;
    text-transform: uppercase;
    letter-spacing: .06em;
    opacity: 0.55;
    margin: 24px 0 10px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  label {
    display:     block;
    font-size:   12px;
    opacity:     0.75;
    margin:      10px 0 3px;
  }
  .row {
    display: flex;
    gap: 6px;
  }
  .row input { flex: 1; }
  input[type="text"],
  input[type="password"],
  input[type="url"],
  select {
    width:        100%;
    background:   var(--vscode-input-background);
    color:        var(--vscode-input-foreground);
    border:       1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 3px;
    padding:      5px 8px;
    font-family:  inherit;
    font-size:    inherit;
    outline:      none;
  }
  input:focus { border-color: var(--vscode-focusBorder); }
  select:focus { border-color: var(--vscode-focusBorder); }
  .test-btn {
    padding:       5px 12px;
    border-radius: 3px;
    border:        1px solid var(--vscode-button-secondaryBorder, var(--vscode-panel-border));
    background:    transparent;
    color:         var(--vscode-foreground);
    cursor:        pointer;
    font-size:     12px;
    font-family:   inherit;
    white-space:   nowrap;
  }
  .test-btn:hover { opacity: 0.85; }
  .status-line {
    font-size:  11px;
    margin-top: 4px;
    min-height: 16px;
    opacity:    0.8;
  }
  .status-line.ok    { color: var(--vscode-testing-iconPassed, #73c991); }
  .status-line.error { color: var(--vscode-inputValidation-errorForeground, #f48771); }
  .actions {
    margin-top: 28px;
    display:    flex;
    gap:        8px;
  }
  .save-btn {
    padding:       7px 20px;
    border-radius: 3px;
    border:        none;
    background:    var(--vscode-button-background);
    color:         var(--vscode-button-foreground);
    cursor:        pointer;
    font-size:     13px;
    font-family:   inherit;
  }
  .save-btn:hover { background: var(--vscode-button-hoverBackground); }
  .hint {
    font-size: 11px;
    opacity: 0.55;
    margin-top: 6px;
  }
  #save-result {
    margin-top: 10px;
    font-size:  12px;
    min-height: 18px;
  }
  #save-result.ok    { color: var(--vscode-testing-iconPassed, #73c991); }
  #save-result.error { color: var(--vscode-inputValidation-errorForeground, #f48771); }

  .model-input {
    margin-top: 6px;
  }

  .hidden {
    display: none;
  }
</style>
</head>
<body>
<h2>Punni Settings</h2>

<h3>Ollama</h3>

<label>Base URL</label>
<div class="row">
  <input id="ollama-url" type="url" value="${escHtml(s.ollama.url)}" placeholder="http://localhost:11434">
  <button class="test-btn" id="test-ollama-btn">Test Connection</button>
  <button class="test-btn" id="refresh-ollama-models-btn">Refresh Models</button>
</div>
<div class="status-line" id="ollama-status"></div>

<label>Chat Model</label>
<select id="chat-model-select">${chatModelOptions}</select>
<input id="chat-model-input" class="model-input hidden" type="text" value="${escHtml(s.ollama.chatModel)}" placeholder="llama3.1:8b-instruct-q4_K_M">

<label>Embedding Model</label>
<select id="embed-model-select">${embedModelOptions}</select>
<input id="embed-model-input" class="model-input hidden" type="text" value="${escHtml(s.ollama.embeddingModel)}" placeholder="nomic-embed-text">

<h3>Qdrant</h3>

<label>Base URL <span style="opacity:.5">(leave empty to use in-memory store)</span></label>
<div class="row">
  <input id="qdrant-url" type="url" value="${escHtml(s.qdrant.url)}" placeholder="http://localhost:6333">
  <button class="test-btn" id="test-qdrant-btn">Test Connection</button>
</div>
<div class="status-line" id="qdrant-status"></div>

<label>API Key <span style="opacity:.5">(optional)</span></label>
<input id="qdrant-key" type="password" value="${escHtml(s.qdrant.apiKey)}" placeholder="Leave empty if not required">

<h3>Vision-Language Model (VLM)</h3>

<label>VLM Model Name <span style="opacity:.5">(for image / PDF analysis; leave empty to use Chat Model)</span></label>
<input id="vlm-model" type="text" value="${escHtml(s.vlm.model)}" placeholder="llava:13b  ·  moondream  ·  bakllava">

<div class="actions">
  <button class="save-btn" id="save-btn">Save</button>
</div>
<div id="save-result"></div>
<p class="hint">After saving, reload the VS Code window (Ctrl+Shift+P → "Reload Window") to apply changes.</p>

<script>
  const vscode = acquireVsCodeApi();
  const initialModels = {
    chat: ${JSON.stringify(modelLists.chat)},
    embed: ${JSON.stringify(modelLists.embedding)}
  };

  function setModelOptions(kind, models, currentValue) {
    const select = document.getElementById(kind + '-model-select');
    const input = document.getElementById(kind + '-model-input');
    const list = Array.isArray(models) ? models.filter(Boolean) : [];

    select.innerHTML = '';

    if (list.length === 0) {
      select.classList.add('hidden');
      input.classList.remove('hidden');
      input.value = currentValue || '';
      return;
    }

    select.classList.remove('hidden');
    input.classList.add('hidden');

    const current = (currentValue || '').trim();
    const values = list.includes(current) || !current ? list : [current, ...list];
    for (const model of values) {
      const option = document.createElement('option');
      option.value = model;
      option.textContent = model;
      select.appendChild(option);
    }

    select.value = current && values.includes(current) ? current : values[0];
  }

  function getModelValue(kind) {
    const select = document.getElementById(kind + '-model-select');
    const input = document.getElementById(kind + '-model-input');
    if (!select.classList.contains('hidden')) return select.value.trim();
    return input.value.trim();
  }

  setModelOptions('chat', initialModels.chat, ${JSON.stringify(s.ollama.chatModel)});
  setModelOptions('embed', initialModels.embed, ${JSON.stringify(s.ollama.embeddingModel)});

  document.getElementById('test-ollama-btn').addEventListener('click', () => {
    const url = document.getElementById('ollama-url').value.trim();
    document.getElementById('ollama-status').textContent = 'Testing…';
    document.getElementById('ollama-status').className = 'status-line';
    vscode.postMessage({ type: 'testOllama', url });
  });

  document.getElementById('refresh-ollama-models-btn').addEventListener('click', () => {
    const url = document.getElementById('ollama-url').value.trim();
    document.getElementById('ollama-status').textContent = 'Refreshing model list…';
    document.getElementById('ollama-status').className = 'status-line';
    vscode.postMessage({ type: 'refreshOllamaModels', url });
  });

  document.getElementById('test-qdrant-btn').addEventListener('click', () => {
    const url = document.getElementById('qdrant-url').value.trim();
    document.getElementById('qdrant-status').textContent = 'Testing…';
    document.getElementById('qdrant-status').className = 'status-line';
    vscode.postMessage({ type: 'testQdrant', url });
  });

  document.getElementById('save-btn').addEventListener('click', () => {
    vscode.postMessage({
      type:            'settingsSave',
      ollamaUrl:       document.getElementById('ollama-url').value.trim(),
      chatModel:       getModelValue('chat'),
      embeddingModel:  getModelValue('embed'),
      qdrantUrl:       document.getElementById('qdrant-url').value.trim(),
      qdrantApiKey:    document.getElementById('qdrant-key').value,
      vlmModel:        document.getElementById('vlm-model').value.trim(),
    });
  });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'testResult') {
      const el = document.getElementById(data.target === 'ollama' ? 'ollama-status' : 'qdrant-status');
      el.textContent = (data.ok ? '✓ ' : '✗ ') + data.message;
      el.className   = 'status-line ' + (data.ok ? 'ok' : 'error');
    }
    if (data.type === 'saveResult') {
      const el = document.getElementById('save-result');
      if (data.ok) {
        el.textContent = '✓ Settings saved successfully.';
        el.className   = 'ok';
      } else {
        el.textContent = '✗ Save failed: ' + (data.message ?? 'unknown error');
        el.className   = 'error';
      }
    }
      if (data.type === 'ollamaModelsLoaded') {
        setModelOptions('chat', data.chatModels ?? [], getModelValue('chat'));
        setModelOptions('embed', data.embedModels ?? [], getModelValue('embed'));
      }
  });
</script>
</body>
</html>`;
}

async function safeListOllamaModelNames(
    url: string,
    timeoutMs: number
): Promise<{ chat: string[]; embedding: string[] }> {
    try {
        const testProvider = new OllamaProvider({
            url,
            requestTimeoutMs: timeoutMs,
            keepAliveSec: 0,
        });
        const [chat, embedding] = await Promise.all([
            testProvider.listChatModels(),
            testProvider.listEmbeddingModels(),
        ]);

        return {
            chat: chat.map((m) => m.id).sort((a, b) => a.localeCompare(b)),
            embedding: embedding.map((m) => m.id).sort((a, b) => a.localeCompare(b)),
        };
    } catch {
        return { chat: [], embedding: [] };
    }
}

// ── Webview HTML ──────────────────────────────────────────────────────────────

function chatWebviewHtml(iconUri: string = '', agentIconUris: Record<string, string> = {}): string {
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Punni</title>
<script>
  const PUNNI_ICON_URI = ${JSON.stringify(iconUri)};
  const PUNNI_AGENT_ICON_URIS = ${JSON.stringify(agentIconUris)};
</script>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    font-family: var(--vscode-font-family);
    font-size:   var(--vscode-font-size);
    color:       var(--vscode-foreground);
    background:  var(--vscode-editor-background);
    display:     flex;
    flex-direction: column;
    height:      100vh;
    overflow:    hidden;
  }

  /* ── Input container (shared border, Copilot-style) ── */
  #input-container {
    flex-shrink:   0;
    background:    var(--vscode-input-background);
    border:        1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 6px;
    margin:        0 8px 10px;
    transition:    border-color 0.1s;
  }

  #input-container.focused {
    border-color: var(--vscode-focusBorder);
    outline:      none;
  }

  /* ── Mode dropdown button ── */
  #mode-dropdown-wrapper {
    position: relative;
  }

  #mode-btn {
    display:     flex;
    align-items: center;
    gap:         5px;
    padding:     3px 8px;
    background:  transparent;
    color:       var(--vscode-foreground);
    border:      none;
    border-radius: 3px;
    cursor:      pointer;
    font-size:   12px;
    font-family: inherit;
    opacity:     0.75;
    white-space: nowrap;
  }

  #mode-btn:hover {
    background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.12));
    opacity:    1;
  }

  .mode-chevron {
    opacity:    0.6;
    flex-shrink: 0;
  }

  /* ── Mode popup ── */
  #mode-popup {
    position:   absolute;
    bottom:     calc(100% + 4px);
    left:       0;
    background: var(--vscode-editorWidget-background, var(--vscode-input-background));
    border:     1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 4px;
    box-shadow: 0 4px 14px rgba(0,0,0,0.28);
    min-width:  140px;
    z-index:    100;
    overflow:   hidden;
  }

  #mode-popup.hidden { display: none; }

  .mode-option {
    display:     flex;
    align-items: center;
    gap:         8px;
    width:       100%;
    padding:     7px 12px;
    background:  transparent;
    color:       var(--vscode-foreground);
    border:      none;
    cursor:      pointer;
    font-size:   12px;
    font-family: inherit;
    text-align:  left;
  }

  .mode-option:hover {
    background: var(--vscode-list-hoverBackground);
  }

  .mode-option.active {
    color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
  }

  .mode-option .mode-check {
    width:    14px;
    flex-shrink: 0;
    opacity:  0;
  }

  .mode-option.active .mode-check {
    opacity: 1;
  }

  #ollama-banner {
    display:     none;
    padding:     8px 14px;
    background:  var(--vscode-inputValidation-warningBackground, rgba(204,167,0,.12));
    border-bottom: 1px solid var(--vscode-inputValidation-warningBorder, #cca700);
    font-size:   12px;
    flex-shrink: 0;
    align-items: center;
    gap:         8px;
  }
  #ollama-banner.visible { display: flex; }

  .banner-link {
    cursor:     pointer;
    color:      var(--vscode-textLink-foreground);
    text-decoration: underline;
    background: none;
    border:     none;
    font:       inherit;
    font-size:  12px;
    padding:    0;
    flex-shrink: 0;
  }

  /* ── Message list ── */
  #messages {
    flex: 1;
    overflow-y: auto;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .message {
    max-width: 100%;
    line-height: 1.5;
  }

  .message.user {
    align-self: flex-end;
    background: var(--vscode-button-background);
    color:      var(--vscode-button-foreground);
    padding:    8px 12px;
    border-radius: 10px 10px 2px 10px;
    max-width:  80%;
    word-break: break-word;
  }

  /* Attachment thumbnails rendered under the user message text */
  .msg-attachments {
    display:   flex;
    flex-wrap: wrap;
    gap:       6px;
    margin-top: 8px;
  }

  .msg-thumb {
    width:         80px;
    height:        80px;
    object-fit:    cover;
    border-radius: 5px;
    border:        1px solid rgba(255,255,255,0.25);
    cursor:        pointer;
    display:       block;
    flex-shrink:   0;
  }

  .msg-thumb:hover { opacity: 0.85; }

  .msg-file-pill {
    display:       inline-flex;
    align-items:   center;
    gap:           4px;
    font-size:     11px;
    padding:       4px 8px;
    background:    rgba(255,255,255,0.12);
    border-radius: 4px;
    max-width:     160px;
    overflow:      hidden;
    text-overflow: ellipsis;
    white-space:   nowrap;
  }

  .message.assistant {
    align-self:  flex-start;
    max-width:   95%;
    display:     flex;
    align-items: flex-start;
    gap:         8px;
  }

  .assistant-avatar-col {
    display:        flex;
    flex-direction: column;
    align-items:    center;
    gap:            4px;
    flex-shrink:    0;
    margin-top:     4px;
  }

  .assistant-icon {
    flex-shrink:     0;
    width:           30px;
    height:          30px;
    border-radius:   50%;
    background:      #99FF99;
    display:         flex;
    align-items:     center;
    justify-content: flex-start;
    gap:             0;
    padding:         0;
    overflow:        hidden;
    position:        relative;
    transition:
      width 0.48s ease,
      border-radius 0.48s ease,
      padding 0.48s ease,
      gap 0.48s ease,
      background-color 0.24s ease;
  }

  .assistant-icon svg,
  .assistant-icon img {
    width:  24px;
    height: 24px;
  }

  .assistant-avatar {
    width:        24px;
    height:       24px;
    margin-left:  3px;
    flex-shrink:  0;
    opacity:      1;
    transition:   opacity 0.3s ease;
  }

  .assistant-role-caption {
    display:       none;
    align-items:   center;
    gap:           5px;
    padding-right: 8px;
    white-space:   nowrap;
    color:         #1f2a1f;
    font-size:     11px;
    font-weight:   600;
    letter-spacing: 0.01em;
  }

  .assistant-role-caption img {
    width:        14px;
    height:       14px;
    flex-shrink:  0;
    filter:       drop-shadow(0 0 0 rgba(255,255,255,0));
  }

  @keyframes punniShimmer {
    0% { filter: brightness(0.82); opacity: 0.7; }
    50% { filter: brightness(1.08); opacity: 1; }
    100% { filter: brightness(0.82); opacity: 0.7; }
  }

  .assistant-role-caption.shimmer,
  .assistant-role-caption.shimmer img {
    animation: punniShimmer 1.2s ease-in-out infinite;
  }

  .assistant-thinking-dots {
    display: none;
    align-items: center;
    gap: 4px;
    margin-left: 2px;
  }

  .assistant-thinking-dots span {
    width:         2.5px;
    height:        2.5px;
    border-radius: 50%;
    background:    rgba(34, 51, 46, 0.72);
    animation:     typingBounce 2.1s ease-in-out infinite;
  }

  .assistant-thinking-dots span:nth-child(2) { animation-delay: 0.28s; }
  .assistant-thinking-dots span:nth-child(3) { animation-delay: 0.56s; }

  .message.assistant.thinking .assistant-icon {
    width:         170px;
    border-radius: 999px;
    padding:       0 8px 0 4px;
    gap:           6px;
    justify-content: flex-start;
  }

  .message.assistant.thinking .assistant-role-caption {
    display: inline-flex;
  }

  .message.assistant.thinking .assistant-thinking-dots {
    display: inline-flex;
  }

  .message.assistant.resolved .assistant-icon {
    width:         30px;
    border-radius: 50%;
    padding:       0;
    gap:           0;
  }

  .message.assistant.resolved .assistant-role-caption {
    display: inline-flex;
    opacity: 0;
    transform: translateX(-4px);
    transition: opacity 0.32s ease, transform 0.32s ease;
  }

  .assistant-agent-badge {
    display:        none;
    align-items:    center;
    gap:            4px;
    font-size:      10px;
    opacity:        0.8;
    color:          var(--vscode-descriptionForeground, var(--vscode-foreground));
    white-space:    nowrap;
  }

  .assistant-agent-badge img {
    width: 11px;
    height: 11px;
    opacity: 0.85;
  }

  .assistant-agent-badge.visible {
    display: inline-flex;
  }

  .message.assistant .bubble {
    background:    var(--vscode-editorWidget-background, var(--vscode-editor-background));
    border:        1px solid var(--vscode-panel-border);
    border-radius: 2px 10px 10px 10px;
    padding:       8px 12px;
    white-space:   pre-wrap;
    word-break:    break-word;
    min-width:     40px;
  }

  .message.assistant.thinking .bubble {
    display: none;
  }

  @keyframes blink { 50% { opacity: 0; } }

  @keyframes typingBounce {
    0%, 60%, 100% { opacity: 0.4; transform: translateY(0); }
    30%            { opacity: 1;   transform: translateY(-4px); }
  }

  .message.error .bubble {
    border-color: var(--vscode-inputValidation-errorBorder);
    color:        var(--vscode-inputValidation-errorForeground, #f48771);
  }

  /* ── Citations ── */
  .citations {
    display:   flex;
    flex-wrap: wrap;
    gap:       4px;
    margin-top: 6px;
  }

  .citation-btn {
    font-size:     11px;
    padding:       2px 6px;
    border:        1px solid var(--vscode-panel-border);
    border-radius: 3px;
    background:    transparent;
    color:         var(--vscode-textLink-foreground);
    cursor:        pointer;
  }

  .citation-btn:hover { text-decoration: underline; }

  /* ── Attachment strip ── */
  #attachment-strip {
    display:  flex;
    flex-wrap: wrap;
    gap:      6px;
    padding:  6px 10px 0;
  }

  #attachment-strip.hidden { display: none; }

  .attach-pill {
    display:       flex;
    align-items:   center;
    gap:           5px;
    background:    var(--vscode-input-background);
    border:        1px solid var(--vscode-panel-border);
    border-radius: 4px;
    padding:       3px 6px;
    font-size:     11px;
    max-width:     180px;
  }

  .attach-thumb {
    width:         24px;
    height:        24px;
    object-fit:    cover;
    border-radius: 2px;
    flex-shrink:   0;
  }

  .attach-icon {
    width:       20px;
    height:      20px;
    flex-shrink: 0;
    opacity:     0.7;
    font-size:   16px;
    text-align:  center;
    line-height: 20px;
  }

  .attach-name {
    flex:          1;
    overflow:      hidden;
    text-overflow: ellipsis;
    white-space:   nowrap;
    opacity:       0.85;
  }

  .attach-remove {
    background:  none;
    border:      none;
    cursor:      pointer;
    opacity:     0.5;
    font-size:   13px;
    line-height: 1;
    flex-shrink: 0;
    padding:     0 2px;
    color:       inherit;
  }

  .attach-remove:hover { opacity: 1; }

  /* ── Input footer (mode + spacer + action buttons) ── */
  #input-footer {
    display:     flex;
    align-items: center;
    gap:         2px;
    padding:     4px 6px;
  }

  /* ── Input area (prompt row) ── */
  #input-area {
    display:     flex;
    gap:         6px;
    padding:     6px 10px 0;
    align-items: flex-end;
  }

  #attach-btn {
    padding:       0;
    border-radius: 3px;
    border:        none;
    background:    transparent;
    color:         var(--vscode-foreground);
    cursor:        pointer;
    font-size:     18px;
    line-height:   1;
    height:        30px;
    width:         30px;
    flex-shrink:   0;
    display:       flex;
    align-items:   center;
    justify-content: center;
    opacity:       0.7;
  }

  #attach-btn:hover { opacity: 1; }
  #attach-btn:disabled { opacity: 0.3; cursor: default; }

  #prompt {
    flex:           1;
    resize:         none;
    background:     transparent;
    color:          var(--vscode-input-foreground);
    border:         none;
    border-radius:  0;
    padding:        4px 0;
    font-family:    inherit;
    font-size:      inherit;
    min-height:     28px;
    max-height:     160px;
    overflow-y:     auto;
    outline:        none;
  }

  #prompt:focus { outline: none; }

  #send-btn, #cancel-btn {
    padding:        0;
    border-radius:  3px;
    border:         none;
    cursor:         pointer;
    font-size:      13px;
    font-family:    inherit;
    height:         30px;
    width:          30px;
    flex-shrink:    0;
    display:        flex;
    align-items:    center;
    justify-content: center;
  }

  #send-btn {
    background: var(--vscode-button-background);
    color:      var(--vscode-button-foreground);
  }

  #send-btn:hover { background: var(--vscode-button-hoverBackground); }
  #send-btn:disabled { opacity: 0.5; cursor: default; }

  #cancel-btn {
    background: transparent;
    color:      var(--vscode-foreground);
    display:    none;
  }

  #cancel-btn.visible { display: flex; }
  #cancel-btn:hover { opacity: 0.85; }

  /* ── ToolCard ── */
  .tool-card {
    border:        1px solid var(--vscode-panel-border);
    border-radius: 6px;
    margin:        6px 0;
    overflow:      hidden;
    font-size:     12px;
  }

  .tool-card-header {
    display:         flex;
    align-items:     center;
    gap:             6px;
    padding:         6px 10px;
    background:      var(--vscode-editorWidget-background, var(--vscode-editor-background));
    border-bottom:   1px solid var(--vscode-panel-border);
    cursor:          pointer;
    user-select:     none;
  }

  .tool-card-header .tool-name {
    font-weight: 600;
    font-family: var(--vscode-editor-font-family, monospace);
  }

  .tool-card-header .tool-status {
    margin-left: auto;
    opacity:     0.7;
    font-size:   11px;
  }

  .tool-card-header .tool-status.error { color: var(--vscode-inputValidation-errorForeground, #f48771); }
  .tool-card-header .tool-status.ok    { color: var(--vscode-testing-iconPassed, #73c991); }

  .tool-card-body {
    padding:    8px 10px;
    background: var(--vscode-input-background);
  }

  .tool-args {
    font-family: var(--vscode-editor-font-family, monospace);
    white-space: pre-wrap;
    word-break:  break-all;
    color:       var(--vscode-foreground);
    opacity:     0.85;
    margin-bottom: 8px;
    font-size:   11px;
  }

  .tool-permission-buttons {
    display: flex;
    gap:     6px;
    flex-wrap: wrap;
  }

  .perm-btn {
    padding:       3px 10px;
    border-radius: 3px;
    border:        1px solid var(--vscode-panel-border);
    cursor:        pointer;
    font-size:     11px;
    font-family:   inherit;
    background:    transparent;
    color:         var(--vscode-foreground);
  }

  .perm-btn.allow       { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: var(--vscode-button-background); }
  .perm-btn.allow-sess  { border-color: var(--vscode-button-background); color: var(--vscode-button-background); }
  .perm-btn.always-allow{ border-color: var(--vscode-testing-iconPassed, #73c991); color: var(--vscode-testing-iconPassed, #73c991); }
  .perm-btn.deny        { border-color: var(--vscode-inputValidation-errorBorder, #f48771); color: var(--vscode-inputValidation-errorForeground, #f48771); }
  .perm-btn.always-deny { background: var(--vscode-inputValidation-errorBorder, #f48771); color: #fff; border-color: var(--vscode-inputValidation-errorBorder, #f48771); }
  .perm-btn:hover       { opacity: 0.85; }

  .tool-result {
    font-family:   var(--vscode-editor-font-family, monospace);
    font-size:     11px;
    white-space:   pre-wrap;
    word-break:    break-all;
    max-height:    200px;
    overflow-y:    auto;
    padding-top:   6px;
    border-top:    1px solid var(--vscode-panel-border);
    margin-top:    6px;
    opacity:       0.85;
  }

  .tool-result.hidden { display: none; }

  .agent-paused {
    padding:       10px 12px;
    border:        1px solid var(--vscode-inputValidation-warningBorder, #cca700);
    border-radius: 6px;
    background:    var(--vscode-inputValidation-warningBackground, rgba(204,167,0,.1));
    font-size:     12px;
    margin:        6px 0;
  }

  /* ── PlanRenderer ── */
  .plan-card {
    border:        1px solid var(--vscode-panel-border);
    border-radius: 6px;
    overflow:      hidden;
    font-size:     13px;
    margin:        4px 0;
  }

  .plan-header {
    padding:     10px 14px;
    background:  var(--vscode-editorWidget-background, var(--vscode-editor-background));
    border-bottom: 1px solid var(--vscode-panel-border);
    font-weight: 600;
    font-size:   14px;
  }

  .plan-body {
    padding: 10px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .plan-context {
    color:     var(--vscode-foreground);
    opacity:   0.8;
    font-size: 12px;
    line-height: 1.5;
  }

  .plan-section-title {
    font-weight: 600;
    font-size:   12px;
    text-transform: uppercase;
    letter-spacing: .05em;
    opacity: 0.6;
    margin-bottom: 4px;
  }

  .plan-steps {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .plan-step {
    display:       flex;
    gap:           8px;
    align-items:   flex-start;
    padding:       6px 8px;
    border:        1px solid var(--vscode-panel-border);
    border-radius: 4px;
    background:    var(--vscode-input-background);
  }

  .plan-step-check {
    flex-shrink: 0;
    margin-top:  2px;
    cursor:      pointer;
    accent-color: var(--vscode-button-background);
  }

  .plan-step-body { flex: 1; }

  .plan-step-desc {
    font-size:   13px;
    line-height: 1.4;
  }

  .plan-step-meta {
    font-size:   11px;
    opacity:     0.65;
    margin-top:  3px;
    font-family: var(--vscode-editor-font-family, monospace);
  }

  .plan-step-verify {
    font-size:  11px;
    opacity:    0.7;
    margin-top: 2px;
    font-style: italic;
  }

  .plan-list {
    margin:  0;
    padding: 0 0 0 16px;
    font-size: 12px;
    line-height: 1.6;
    opacity: 0.85;
  }

  .plan-actions {
    display:    flex;
    gap:        6px;
    margin-top: 4px;
    flex-wrap:  wrap;
  }

  .plan-action-btn {
    padding:       4px 12px;
    border-radius: 3px;
    border:        1px solid var(--vscode-button-secondaryBorder, var(--vscode-panel-border));
    background:    transparent;
    color:         var(--vscode-foreground);
    cursor:        pointer;
    font-size:     12px;
    font-family:   inherit;
  }

  .plan-action-btn:hover { opacity: 0.85; }

  .plan-action-btn.primary {
    background:   var(--vscode-button-background);
    color:        var(--vscode-button-foreground);
    border-color: var(--vscode-button-background);
  }

  /* ── Loop Agent TaskList ── */
  .loop-header {
    padding:       10px 14px;
    background:    var(--vscode-editorWidget-background, var(--vscode-editor-background));
    border:        1px solid var(--vscode-panel-border);
    border-radius: 6px 6px 0 0;
    display:       flex;
    align-items:   center;
    gap:           8px;
    font-weight:   600;
    font-size:     13px;
  }

  .loop-header .loop-file {
    flex:         1;
    font-size:    11px;
    font-family:  var(--vscode-editor-font-family, monospace);
    opacity:      0.7;
    overflow:     hidden;
    text-overflow: ellipsis;
    white-space:  nowrap;
  }

  .loop-stop-btn {
    padding:       3px 10px;
    border-radius: 3px;
    border:        1px solid var(--vscode-inputValidation-errorBorder, #f48771);
    color:         var(--vscode-inputValidation-errorForeground, #f48771);
    background:    transparent;
    cursor:        pointer;
    font-size:     11px;
    font-family:   inherit;
  }
  .loop-stop-btn:hover { opacity: 0.85; }

  .task-list {
    border:        1px solid var(--vscode-panel-border);
    border-top:    none;
    border-radius: 0 0 6px 6px;
    overflow:      hidden;
    font-size:     12px;
    margin-bottom: 6px;
  }

  .task-item {
    display:     flex;
    align-items: flex-start;
    gap:         8px;
    padding:     5px 12px;
    border-bottom: 1px solid var(--vscode-panel-border);
    line-height: 1.4;
    transition:  background 0.2s;
  }

  .task-item:last-child { border-bottom: none; }

  .task-item.active {
    background: var(--vscode-editor-selectionHighlightBackground, rgba(255,255,255,.05));
  }

  .task-item .task-icon  { flex-shrink: 0; width: 14px; text-align: center; font-size: 11px; }
  .task-item .task-text  { flex: 1; word-break: break-word; opacity: 0.9; }
  .task-item.done        { opacity: 0.5; }
  .task-item.failed .task-text { color: var(--vscode-inputValidation-errorForeground, #f48771); }
  .task-item.skipped     { opacity: 0.4; }

  .loop-log {
    border:        1px solid var(--vscode-panel-border);
    border-radius: 6px;
    padding:       6px 10px;
    font-family:   var(--vscode-editor-font-family, monospace);
    font-size:     11px;
    background:    var(--vscode-input-background);
    margin-top:    4px;
    max-height:    120px;
    overflow-y:    auto;
    opacity:       0.85;
  }

  .loop-log-entry {
    border-bottom: 1px solid var(--vscode-panel-border);
    padding:       2px 0;
    white-space:   pre-wrap;
    word-break:    break-all;
  }

  .loop-log-entry:last-child { border-bottom: none; }

  .loop-paused, .loop-done {
    padding:       10px 12px;
    border-radius: 6px;
    font-size:     12px;
    margin:        6px 0;
  }

  .loop-paused {
    border:     1px solid var(--vscode-inputValidation-warningBorder, #cca700);
    background: var(--vscode-inputValidation-warningBackground, rgba(204,167,0,.1));
  }

  .loop-done {
    border:     1px solid var(--vscode-testing-iconPassed, #73c991);
    background: rgba(115,201,145,.08);
  }
</style>
</head>
<body>

<!-- Ollama connection banner -->
<div id="ollama-banner">
  <span id="ollama-banner-text">⚠ Checking Ollama connection…</span>
  <button class="banner-link" id="banner-settings-btn">Open Settings</button>
</div>

<!-- Messages -->
<div id="messages"></div>

<!-- Input container: shared border, attachment strip + textarea + footer -->
<div id="input-container">
  <div id="attachment-strip" class="hidden"></div>
  <div id="input-area">
    <textarea id="prompt" rows="1" placeholder="Ask about your codebase…"></textarea>
  </div>
  <div id="input-footer">
    <!-- Mode dropdown -->
    <div id="mode-dropdown-wrapper">
      <button id="mode-btn" type="button" title="Switch chat mode">
        <span id="mode-btn-label">Ask</span>
        <svg class="mode-chevron" width="8" height="5" viewBox="0 0 8 5" fill="currentColor" aria-hidden="true">
          <path d="M0 0l4 5 4-5H0z"/>
        </svg>
      </button>
      <div id="mode-popup" class="hidden" role="menu">
        <button class="mode-option active" data-mode="ask" role="menuitem">
          <svg class="mode-check" width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><path d="M1 6l3.5 3.5L11 2"/></svg>
          Ask
        </button>
        <button class="mode-option" data-mode="agent" role="menuitem">
          <svg class="mode-check" width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><path d="M1 6l3.5 3.5L11 2"/></svg>
          Agent
        </button>
        <button class="mode-option" data-mode="plan" role="menuitem">
          <svg class="mode-check" width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><path d="M1 6l3.5 3.5L11 2"/></svg>
          Plan
        </button>
        <button class="mode-option" data-mode="loopAgent" role="menuitem">
          <svg class="mode-check" width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><path d="M1 6l3.5 3.5L11 2"/></svg>
          Loop Agent
        </button>
      </div>
    </div>
    <div style="flex:1"></div>
    <button id="attach-btn" title="Attach file (+)">+</button>
    <button id="cancel-btn" title="Stop">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><rect x="2" y="2" width="10" height="10" rx="1"/></svg>
    </button>
    <button id="send-btn" title="Send (Enter)">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 1.5l13 5.5-13 5.5V9l9-2-9-2V1.5z"/></svg>
    </button>
  </div>
</div>

<script>
  const vscode          = acquireVsCodeApi();
  const messagesEl      = document.getElementById('messages');
  const promptEl        = document.getElementById('prompt');
  const sendBtn         = document.getElementById('send-btn');
  const cancelBtn       = document.getElementById('cancel-btn');
  const attachBtn       = document.getElementById('attach-btn');
  const attachStrip     = document.getElementById('attachment-strip');
  const banner          = document.getElementById('ollama-banner');
  const inputContainer  = document.getElementById('input-container');

  // ── State ──────────────────────────────────────────────────────────────────

  let streaming       = false;
  let currentBubble   = null;   // DOM element currently receiving deltas
  let currentAgentRole = 'assistant';
  let ollamaOk        = true;   // tracks last known Ollama status
  // Map of attachment id → { name, kind, thumbnailDataUrl? }
  const attachments   = new Map();
  const MAX_IMAGES    = 5;

  const ROLE_VIEW = {
    assistant: { color: '#99FF99', icon: PUNNI_AGENT_ICON_URIS.support || '', title: 'Punni', badge: 'Assistant' },
    explorer:  { color: '#FFCC33', icon: PUNNI_AGENT_ICON_URIS.explore || '', title: 'Punni Explorer', badge: 'Explorer' },
    analyst:   { color: '#6666FF', icon: PUNNI_AGENT_ICON_URIS.analyze || '', title: 'Punni Analyst', badge: 'Analyst' },
    architect: { color: '#999933', icon: PUNNI_AGENT_ICON_URIS.architecture || '', title: 'Punni Architect', badge: 'Architect' },
    planner:   { color: '#33CCFF', icon: PUNNI_AGENT_ICON_URIS.plan || '', title: 'Punni Planner', badge: 'Planner' },
    coder:     { color: '#6699CC', icon: PUNNI_AGENT_ICON_URIS.coding || '', title: 'Punni Coder', badge: 'Coder' },
    tester:    { color: '#FF99CC', icon: PUNNI_AGENT_ICON_URIS.test || '', title: 'Punni Tester', badge: 'Tester' },
  };

  document.getElementById('banner-settings-btn').addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' });
  });

  // ── Shared-border focus tracking ───────────────────────────────────────────

  inputContainer.addEventListener('focusin', () => {
    inputContainer.classList.add('focused');
  });
  inputContainer.addEventListener('focusout', e => {
    if (!inputContainer.contains(e.relatedTarget)) {
      inputContainer.classList.remove('focused');
    }
  });

  // ── Mode dropdown ──────────────────────────────────────────────────────────

  let currentMode = 'ask';
  const modeBtn   = document.getElementById('mode-btn');
  const modePopup = document.getElementById('mode-popup');
  const modeBtnLabel = document.getElementById('mode-btn-label');

  const MODE_LABELS = { ask: 'Ask', agent: 'Agent', plan: 'Plan', loopAgent: 'Loop Agent' };

  function setMode(mode) {
    currentMode = mode;
    modeBtnLabel.textContent = MODE_LABELS[mode] ?? mode;
    modePopup.querySelectorAll('.mode-option').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  }

  modeBtn.addEventListener('click', e => {
    e.stopPropagation();
    modePopup.classList.toggle('hidden');
  });

  modePopup.addEventListener('click', e => {
    const opt = e.target.closest('.mode-option');
    if (!opt) return;
    const mode = opt.dataset.mode;
    setMode(mode);
    modePopup.classList.add('hidden');
    vscode.postMessage({ type: 'setMode', mode });
  });

  // Close popup when clicking outside.
  document.addEventListener('click', () => {
    modePopup.classList.add('hidden');
  });

  // ── Input handling ─────────────────────────────────────────────────────────

  promptEl.addEventListener('input', () => autoResize());

  promptEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  sendBtn.addEventListener('click', send);
  cancelBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'cancelStream' });
    endStream();
  });

  // ── Attach button ──────────────────────────────────────────────────────────

  attachBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'openAttachmentPicker' });
  });

  // ── Paste handler — capture images from clipboard ──────────────────────────
  // Generates the ID here so the strip updates instantly (no extension round-trip).

  document.addEventListener('paste', e => {
    const items = e.clipboardData?.items;
    if (!items) return;

    let foundImage = false;
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) continue;

      // Enforce image cap.
      const imageCount = [...attachments.values()].filter(a => a.kind === 'image').length;
      if (imageCount >= MAX_IMAGES) {
        foundImage = true; // still prevent default paste-as-text
        break;
      }

      const blob = item.getAsFile();
      if (!blob) continue;

      foundImage = true;

      // Capture mimeType NOW (synchronously) — DataTransferItem properties are
      // invalidated after the paste event returns, so item.type becomes '' inside
      // the async FileReader.onload callback.
      const mimeType = item.type || blob.type || 'image/png';
      const ext      = mimeType.split('/')[1]?.split('+')[0] ?? 'png';
      const name     = \`image-\${Date.now()}.\${ext}\`;
      const id       = crypto.randomUUID();

      const reader = new FileReader();
      reader.onload = ev => {
        const dataUrl = ev.target?.result;
        if (typeof dataUrl !== 'string') return;

        // Add to local strip immediately — no round-trip needed.
        attachments.set(id, { id, name, kind: 'image', thumbnailDataUrl: dataUrl });
        renderAttachmentStrip();

        // Notify extension host to store (uses same id, no response sent back).
        vscode.postMessage({ type: 'pasteAttachment', id, name, mimeType, dataUrl });
      };
      reader.readAsDataURL(blob);
    }

    if (foundImage) e.preventDefault();
  });

  // ── Attachment strip rendering ─────────────────────────────────────────────

  function renderAttachmentStrip() {
    attachStrip.innerHTML = '';
    if (attachments.size === 0) {
      attachStrip.classList.add('hidden');
      return;
    }
    attachStrip.classList.remove('hidden');

    for (const [id, att] of attachments) {
      const pill = document.createElement('div');
      pill.className = 'attach-pill';

      if (att.kind === 'image' && att.thumbnailDataUrl) {
        const img = document.createElement('img');
        img.className = 'attach-thumb';
        img.src       = att.thumbnailDataUrl;
        img.alt       = att.name;
        pill.appendChild(img);
      } else {
        const icon = document.createElement('span');
        icon.className   = 'attach-icon';
        icon.textContent = att.kind === 'pdf' ? '📄' : '📝';
        pill.appendChild(icon);
      }

      const nameEl = document.createElement('span');
      nameEl.className   = 'attach-name';
      nameEl.textContent = att.name;
      nameEl.title       = att.name;
      pill.appendChild(nameEl);

      const removeBtn = document.createElement('button');
      removeBtn.className   = 'attach-remove';
      removeBtn.textContent = '✕';
      removeBtn.title       = 'Remove';
      removeBtn.addEventListener('click', () => {
        attachments.delete(id);
        vscode.postMessage({ type: 'removeAttachment', id });
        renderAttachmentStrip();
      });
      pill.appendChild(removeBtn);

      attachStrip.appendChild(pill);
    }
  }

  function send() {
    const text = promptEl.value.trim();
    if (!text || streaming || !ollamaOk) return;

    const attachmentIds  = [...attachments.keys()];
    // Snapshot before clearing so we can embed thumbnails in the bubble.
    const attachmentSnap = [...attachments.values()];

    appendUserMessage(text, attachmentSnap);

    vscode.postMessage({ type: 'sendMessage', text, attachmentIds });

    // Clear strip after snapshot.
    attachments.clear();
    renderAttachmentStrip();

    promptEl.value = '';
    autoResize();
    startStream();
  }

  function startStream() {
    streaming      = true;
    sendBtn.disabled = true;
    cancelBtn.classList.add('visible');

    currentBubble = appendAssistantBubble(currentAgentRole);
    currentBubble.classList.add('streaming');
    setAgentWorkingState(currentBubble, currentAgentRole, true);
  }

  function endStream() {
    streaming        = false;
    sendBtn.disabled = false;
    cancelBtn.classList.remove('visible');
    if (currentBubble) {
      const wrapper   = currentBubble.closest('.message.assistant');
      const iconDots  = wrapper?.querySelector('.assistant-thinking-dots');
      if (wrapper) {
        wrapper.classList.remove('thinking');
        wrapper.classList.add('resolved');
      }
      const vlmStatus = currentBubble.querySelector('.vlm-status');
      if (iconDots)  iconDots.remove();
      if (vlmStatus) vlmStatus.remove();
      syncAgentBadge(wrapper, currentAgentRole);
      currentBubble.classList.remove('streaming');
      currentBubble = null;
    }
  }

  function autoResize() {
    promptEl.style.height = 'auto';
    promptEl.style.height = Math.min(promptEl.scrollHeight, 160) + 'px';
  }

  // ── Message rendering ──────────────────────────────────────────────────────

  function appendUserMessage(text, atts) {
    const el = document.createElement('div');
    el.className = 'message user';

    // Text line.
    const textEl = document.createElement('div');
    textEl.textContent = text;
    el.appendChild(textEl);

    // Attachment thumbnails/pills — shown only when files were attached.
    if (atts && atts.length > 0) {
      const row = document.createElement('div');
      row.className = 'msg-attachments';
      for (const att of atts) {
        if (att.kind === 'image' && att.thumbnailDataUrl) {
          const img = document.createElement('img');
          img.className = 'msg-thumb';
          img.src       = att.thumbnailDataUrl;
          img.alt       = att.name;
          img.title     = att.name;
          row.appendChild(img);
        } else {
          const pill = document.createElement('span');
          pill.className   = 'msg-file-pill';
          pill.textContent = (att.kind === 'pdf' ? '📄 ' : '📝 ') + att.name;
          pill.title       = att.name;
          row.appendChild(pill);
        }
      }
      el.appendChild(row);
    }

    messagesEl.appendChild(el);
    scrollBottom();
    return el;
  }

  function appendAssistantBubble(role = 'assistant') {
    const wrapper = document.createElement('div');
    wrapper.className = 'message assistant';
    wrapper.dataset.agentRole = role;

    const avatarCol = document.createElement('div');
    avatarCol.className = 'assistant-avatar-col';

    const icon = document.createElement('div');
    icon.className = 'assistant-icon';

    if (PUNNI_ICON_URI) {
      const img = document.createElement('img');
      img.src = PUNNI_ICON_URI;
      img.alt = 'Punni';
      img.className = 'assistant-avatar';
      icon.appendChild(img);
    }

    const caption = document.createElement('div');
    caption.className = 'assistant-role-caption shimmer';
    icon.appendChild(caption);

    const badge = document.createElement('div');
    badge.className = 'assistant-agent-badge';

    avatarCol.appendChild(icon);
    avatarCol.appendChild(badge);
    wrapper.appendChild(avatarCol);

    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    wrapper.appendChild(bubble);

    messagesEl.appendChild(wrapper);
    applyAgentVisual(wrapper, role);
    scrollBottom();
    return bubble;
  }

  function applyAgentVisual(wrapper, role) {
    const meta = ROLE_VIEW[role] || ROLE_VIEW.assistant;
    wrapper.dataset.agentRole = role;

    const icon = wrapper.querySelector('.assistant-icon');
    if (icon) {
      icon.style.backgroundColor = meta.color;
    }

    const caption = wrapper.querySelector('.assistant-role-caption');
    if (caption) {
      caption.innerHTML = '';
      if (meta.icon) {
        const iconImg = document.createElement('img');
        iconImg.src = meta.icon;
        iconImg.alt = meta.title;
        caption.appendChild(iconImg);
      }
      const text = document.createElement('span');
      text.textContent = meta.title;
      caption.appendChild(text);
    }

    syncAgentBadge(wrapper, role);
  }

  function syncAgentBadge(wrapper, role) {
    if (!wrapper) return;
    const meta = ROLE_VIEW[role] || ROLE_VIEW.assistant;
    const badge = wrapper.querySelector('.assistant-agent-badge');
    if (!badge) return;

    badge.innerHTML = '';
    if (meta.icon) {
      const img = document.createElement('img');
      img.src = meta.icon;
      img.alt = meta.badge;
      badge.appendChild(img);
    }
    const txt = document.createElement('span');
    txt.textContent = meta.badge;
    badge.appendChild(txt);
    badge.classList.toggle('visible', wrapper.classList.contains('resolved'));
  }

  function setAgentWorkingState(bubbleEl, role, working) {
    if (!bubbleEl) return;
    const wrapper = bubbleEl.closest('.message.assistant');
    if (!wrapper) return;

    applyAgentVisual(wrapper, role);
    currentAgentRole = role;

    wrapper.classList.toggle('thinking', working);
    if (working) {
      wrapper.classList.remove('resolved');
    }

    const caption = wrapper.querySelector('.assistant-role-caption');
    if (caption) {
      caption.classList.toggle('shimmer', working);
    }

    const badge = wrapper.querySelector('.assistant-agent-badge');
    if (badge) {
      badge.classList.toggle('visible', !working && wrapper.classList.contains('resolved'));
    }

    const icon = wrapper.querySelector('.assistant-icon');
    if (!icon) return;

    const dots = icon.querySelector('.assistant-thinking-dots');
    if (working && !dots) {
      const d = document.createElement('div');
      d.className = 'assistant-thinking-dots';
      d.innerHTML = '<span></span><span></span><span></span>';
      icon.appendChild(d);
    }
    if (!working && dots) {
      dots.remove();
    }
  }

  function appendCitations(citations) {
    if (!citations || citations.length === 0) return;
    if (!currentBubble && !messagesEl.lastElementChild) return;

    const wrapper = messagesEl.lastElementChild;
    const row     = document.createElement('div');
    row.className = 'citations';

    for (const c of citations) {
      const btn  = document.createElement('button');
      btn.className   = 'citation-btn';
      btn.textContent = c.label;
      btn.addEventListener('click', () => {
        vscode.postMessage({
          type:      'openCitation',
          filePath:  c.filePath,
          startLine: c.startLine,
          endLine:   c.endLine,
        });
      });
      row.appendChild(btn);
    }

    wrapper.appendChild(row);
  }

  function appendErrorBubble(error) {
    const wrapper = document.createElement('div');
    wrapper.className = 'message error';

    const bubble = document.createElement('div');
    bubble.className   = 'bubble';
    bubble.textContent = 'Error: ' + error;
    wrapper.appendChild(bubble);

    messagesEl.appendChild(wrapper);
    scrollBottom();
  }

  function scrollBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ── ToolCard ───────────────────────────────────────────────────────────────

  // Map requestId → card DOM element so we can update it when result arrives.
  const toolCards = new Map();

  function appendToolCard(requestId, toolName, args) {
    const wrapper = document.createElement('div');
    wrapper.className = 'message assistant';

    const card = document.createElement('div');
    card.className = 'tool-card';
    card.dataset.requestId = requestId;

    const argsStr = JSON.stringify(args, null, 2);

    card.innerHTML = \`
      <div class="tool-card-header">
        <span class="tool-name">\${escHtml(toolName)}</span>
        <span class="tool-status" id="status-\${requestId}">pending…</span>
      </div>
      <div class="tool-card-body">
        <div class="tool-args">\${escHtml(argsStr)}</div>
        <div class="tool-permission-buttons" id="perms-\${requestId}">
          <button class="perm-btn allow"        data-decision="allow-once">Allow once</button>
          <button class="perm-btn allow-sess"   data-decision="allow-session">Allow session</button>
          <button class="perm-btn always-allow" data-decision="always-allow">Always allow</button>
          <button class="perm-btn deny"         data-decision="deny">Deny</button>
          <button class="perm-btn always-deny"  data-decision="always-deny">Always deny</button>
        </div>
        <div class="tool-result hidden" id="result-\${requestId}"></div>
      </div>
    \`;

    // Wire permission buttons.
    card.querySelectorAll('.perm-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const decision = btn.dataset.decision;
        vscode.postMessage({ type: 'toolPermissionResponse', requestId, decision });
        // Update UI immediately.
        document.getElementById('perms-' + requestId).innerHTML = '<em>Decision: ' + escHtml(decision) + '</em>';
        document.getElementById('status-' + requestId).textContent = 'running…';
      });
    });

    // Toggle result collapse on header click.
    card.querySelector('.tool-card-header').addEventListener('click', () => {
      const resultEl = document.getElementById('result-' + requestId);
      if (resultEl) resultEl.classList.toggle('hidden');
    });

    wrapper.appendChild(card);
    messagesEl.appendChild(wrapper);
    toolCards.set(requestId, card);
    scrollBottom();
  }

  function updateToolCard(requestId, content, isError) {
    const card = toolCards.get(requestId);
    if (!card) return;

    const statusEl = document.getElementById('status-' + requestId);
    const resultEl = document.getElementById('result-' + requestId);

    if (statusEl) {
      statusEl.textContent = isError ? 'error' : 'done';
      statusEl.className   = 'tool-status ' + (isError ? 'error' : 'ok');
    }
    if (resultEl) {
      resultEl.textContent = content;
      resultEl.classList.remove('hidden');
    }
  }

  function escHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── PlanRenderer ───────────────────────────────────────────────────────────

  // Holds the most recently rendered plan so Save can access it.
  let _currentPlan = null;

  function renderPlan(plan, citations) {
    _currentPlan = plan;

    const wrapper = document.createElement('div');
    wrapper.className = 'message assistant';

    // Build plan card.
    const card = document.createElement('div');
    card.className = 'plan-card';

    // Header.
    const header = document.createElement('div');
    header.className   = 'plan-header';
    header.textContent = plan.title;
    card.appendChild(header);

    // Body.
    const body = document.createElement('div');
    body.className = 'plan-body';

    // Context paragraph.
    if (plan.context) {
      const ctx = document.createElement('div');
      ctx.className   = 'plan-context';
      ctx.textContent = plan.context;
      body.appendChild(ctx);
    }

    // Steps.
    if (plan.steps && plan.steps.length > 0) {
      const secTitle = document.createElement('div');
      secTitle.className   = 'plan-section-title';
      secTitle.textContent = 'Steps';
      body.appendChild(secTitle);

      const stepsEl = document.createElement('div');
      stepsEl.className = 'plan-steps';

      for (const step of plan.steps) {
        const stepEl = document.createElement('div');
        stepEl.className = 'plan-step';

        const chk = document.createElement('input');
        chk.type      = 'checkbox';
        chk.className = 'plan-step-check';
        stepEl.appendChild(chk);

        const stepBody = document.createElement('div');
        stepBody.className = 'plan-step-body';

        const desc = document.createElement('div');
        desc.className   = 'plan-step-desc';
        desc.textContent = \`\${step.id}. \${step.description}\`;
        stepBody.appendChild(desc);

        if (step.files_touched && step.files_touched.length > 0) {
          const meta = document.createElement('div');
          meta.className   = 'plan-step-meta';
          meta.textContent = step.files_touched.join('  ·  ');
          stepBody.appendChild(meta);
        }

        if (step.verification) {
          const verify = document.createElement('div');
          verify.className   = 'plan-step-verify';
          verify.textContent = '✓ ' + step.verification;
          stepBody.appendChild(verify);
        }

        stepEl.appendChild(stepBody);
        stepsEl.appendChild(stepEl);
      }

      body.appendChild(stepsEl);
    }

    // Risks.
    if (plan.risks && plan.risks.length > 0) {
      const riskTitle = document.createElement('div');
      riskTitle.className   = 'plan-section-title';
      riskTitle.textContent = 'Risks';
      body.appendChild(riskTitle);

      const ul = document.createElement('ul');
      ul.className = 'plan-list';
      for (const r of plan.risks) {
        const li = document.createElement('li');
        li.textContent = r;
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }

    // Open questions.
    if (plan.open_questions && plan.open_questions.length > 0) {
      const qTitle = document.createElement('div');
      qTitle.className   = 'plan-section-title';
      qTitle.textContent = 'Open Questions';
      body.appendChild(qTitle);

      const ul = document.createElement('ul');
      ul.className = 'plan-list';
      for (const q of plan.open_questions) {
        const li = document.createElement('li');
        li.textContent = q;
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }

    // Actions row.
    const actions = document.createElement('div');
    actions.className = 'plan-actions';

    const saveBtn = document.createElement('button');
    saveBtn.className   = 'plan-action-btn primary';
    saveBtn.textContent = 'Save as Markdown';
    saveBtn.addEventListener('click', () => {
      if (_currentPlan) vscode.postMessage({ type: 'savePlanAsMarkdown', plan: _currentPlan });
    });
    actions.appendChild(saveBtn);

    const copyBtn = document.createElement('button');
    copyBtn.className   = 'plan-action-btn';
    copyBtn.textContent = 'Copy JSON';
    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(JSON.stringify(_currentPlan, null, 2));
      copyBtn.textContent = 'Copied!';
      setTimeout(() => { copyBtn.textContent = 'Copy JSON'; }, 1500);
    });
    actions.appendChild(copyBtn);

    body.appendChild(actions);
    card.appendChild(body);
    wrapper.appendChild(card);

    // Citations.
    if (citations && citations.length > 0) {
      const row = document.createElement('div');
      row.className = 'citations';
      for (const c of citations) {
        const btn = document.createElement('button');
        btn.className   = 'citation-btn';
        btn.textContent = c.label;
        btn.addEventListener('click', () => {
          vscode.postMessage({ type: 'openCitation', filePath: c.filePath, startLine: c.startLine, endLine: c.endLine });
        });
        row.appendChild(btn);
      }
      wrapper.appendChild(row);
    }

    messagesEl.appendChild(wrapper);
    scrollBottom();
  }

  // ── Extension messages ─────────────────────────────────────────────────────

  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'streamDelta':
        if (currentBubble) {
          const wrapper = currentBubble.closest('.message.assistant');
          if (wrapper?.classList.contains('thinking')) {
            setAgentWorkingState(currentBubble, currentAgentRole, false);
          }
          currentBubble.textContent += data.delta;
          scrollBottom();
        }
        break;

      case 'streamEnd':
        appendCitations(data.citations);
        endStream();
        break;

      case 'streamError':
        endStream();
        appendErrorBubble(data.error);
        break;

      case 'modeChanged': {
        setMode(data.mode);
        break;
      }

      case 'clearHistory':
        messagesEl.innerHTML = '';
        toolCards.clear();
        currentAgentRole = 'assistant';
        break;

      case 'toolPermissionRequest':
        // End current streaming bubble first (agent's thinking text), then show card.
        if (currentBubble) {
          currentBubble.classList.remove('streaming');
          currentBubble = null;
        }
        appendToolCard(data.requestId, data.toolName, data.args);
        break;

      case 'toolResult':
        updateToolCard(data.requestId, data.content, data.isError);
        // Re-open a new streaming bubble for the next LLM turn.
        currentBubble = appendAssistantBubble(currentAgentRole);
        currentBubble.classList.add('streaming');
        setAgentWorkingState(currentBubble, currentAgentRole, true);
        break;

      case 'agentStatus': {
        if (data.phase === 'start') {
          currentAgentRole = data.role;
          if (!currentBubble) {
            currentBubble = appendAssistantBubble(currentAgentRole);
            currentBubble.classList.add('streaming');
          }

          if (currentBubble.textContent && currentBubble.textContent.trim().length > 0) {
            const prev = currentBubble;
            const prevWrapper = prev.closest('.message.assistant');
            if (prevWrapper) {
              prevWrapper.classList.remove('thinking');
              prevWrapper.classList.add('resolved');
              syncAgentBadge(prevWrapper, prevWrapper.dataset.agentRole || 'assistant');
            }
            currentBubble = appendAssistantBubble(currentAgentRole);
            currentBubble.classList.add('streaming');
          }

          setAgentWorkingState(currentBubble, currentAgentRole, true);
        } else if (data.phase === 'finish' && currentBubble) {
          setAgentWorkingState(currentBubble, data.role, false);
          const wrapper = currentBubble.closest('.message.assistant');
          if (wrapper) {
            wrapper.classList.remove('thinking');
            wrapper.classList.add('resolved');
            syncAgentBadge(wrapper, data.role);
          }
        }
        break;
      }

      case 'agentPaused': {
        if (currentBubble) {
          currentBubble.classList.remove('streaming');
          currentBubble = null;
        }
        const notice = document.createElement('div');
        notice.className   = 'agent-paused';
        notice.textContent = \`Agent paused: reached iteration limit (\${data.iteration}/\${data.maxIterations}). Send another message to continue.\`;
        messagesEl.appendChild(notice);
        endStream();
        scrollBottom();
        break;
      }

      case 'planReady': {
        // Replace the streaming bubble (raw JSON text) with a structured PlanRenderer.
        endStream();
        // Remove the raw-JSON bubble that was just streamed (last assistant message).
        const lastMsg = messagesEl.lastElementChild;
        if (lastMsg && lastMsg.classList.contains('assistant')) {
          lastMsg.remove();
        }
        renderPlan(data.plan, data.citations || []);
        break;
      }

      case 'loopAgentReady':
        renderTaskList(data.taskFilePath, data.tasks, data.total);
        break;

      case 'loopAgentTaskUpdate':
        updateTaskItem(data.taskId, data.status, data.current, data.total);
        break;

      case 'loopAgentPaused': {
        if (currentBubble) { currentBubble.classList.remove('streaming'); currentBubble = null; }
        const notice = document.createElement('div');
        notice.className   = 'loop-paused';
        notice.textContent = \`Loop Agent paused: \${data.reason}\`;
        messagesEl.appendChild(notice);
        endStream();
        scrollBottom();
        break;
      }

      case 'loopAgentDone': {
        if (currentBubble) { currentBubble.classList.remove('streaming'); currentBubble = null; }
        const notice = document.createElement('div');
        notice.className   = 'loop-done';
        notice.textContent = \`Loop Agent finished — \${data.completed} done · \${data.failed} failed · \${data.total} total.\`;
        messagesEl.appendChild(notice);
        endStream();
        scrollBottom();
        break;
      }

      case 'loopAgentLog':
        appendLoopLog(data.entry);
        break;

      case 'attachmentsAdded': {
        for (const att of data.attachments) {
          attachments.set(att.id, att);
        }
        renderAttachmentStrip();
        break;
      }

      case 'vlmStatus': {
        // Show VLM analysis status in the current streaming bubble if present.
        if (currentBubble) {
          let statusEl = currentBubble.querySelector('.vlm-status');
          if (!statusEl) {
            statusEl = document.createElement('div');
            statusEl.className = 'vlm-status';
            statusEl.style.cssText = 'font-size:11px;opacity:0.6;margin-bottom:4px;font-style:italic;';
            currentBubble.insertBefore(statusEl, currentBubble.firstChild);
          }
          statusEl.textContent = data.status;
        }
        break;
      }

      case 'ollamaStatus': {
        ollamaOk = data.ok;
        if (data.ok) {
          banner.classList.remove('visible');
          promptEl.disabled = false;
          if (!streaming) sendBtn.disabled = false;
        } else {
          document.getElementById('ollama-banner-text').textContent =
            \`⚠ Ollama unreachable\${data.message ? ' — ' + data.message : ''}\`;
          banner.classList.add('visible');
          promptEl.disabled = true;
          sendBtn.disabled  = true;
        }
        break;
      }

      case 'loadSession': {
        // Clear and restore the stored session history.
        messagesEl.innerHTML = '';
        toolCards.clear();
        currentBubble    = null;
        currentAgentRole = 'assistant';
        streaming        = false;
        sendBtn.disabled = false;
        cancelBtn.classList.remove('visible');
        // Clear any pending attachments from the previous session.
        attachments.clear();
        renderAttachmentStrip();
        for (const msg of data.session.messages) {
          if (msg.role === 'user') {
            appendUserMessage(msg.content);
          } else if (msg.role === 'assistant') {
            const bubble = appendAssistantBubble('assistant');
            bubble.textContent = msg.content;
            const wrapper = bubble.closest('.message.assistant');
            if (wrapper) {
              wrapper.classList.add('resolved');
              syncAgentBadge(wrapper, 'assistant');
            }
          } else if (msg.role === 'error') {
            appendErrorBubble(msg.content);
          }
        }
        setMode(data.session.mode ?? 'ask');
        break;
      }
    }
  });

  // ── TaskList (Loop Agent) ──────────────────────────────────────────────────

  // Map taskId → DOM element for fast updates.
  const taskItems = new Map();
  let loopLogEl   = null;
  const MAX_LOG   = 10;

  const STATUS_ICON = {
    pending:     '○',
    done:        '✓',
    skipped:     '–',
    failed:      '✗',
    'in-progress': '⟳',
  };

  function renderTaskList(filePath, tasks, total) {
    // Header with file path and Stop button.
    const wrapper = document.createElement('div');
    wrapper.className = 'message assistant';

    const header = document.createElement('div');
    header.className = 'loop-header';

    const title = document.createElement('span');
    title.textContent = \`Loop Agent (\${total} tasks)\`;
    header.appendChild(title);

    const fileSpan = document.createElement('span');
    fileSpan.className   = 'loop-file';
    fileSpan.textContent = filePath.split(/[\\/]/).slice(-2).join('/');
    fileSpan.title       = filePath;
    header.appendChild(fileSpan);

    const stopBtn = document.createElement('button');
    stopBtn.className   = 'loop-stop-btn';
    stopBtn.textContent = 'Stop';
    stopBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'stopLoopAgent' });
    });
    header.appendChild(stopBtn);
    wrapper.appendChild(header);

    // Task list.
    const list = document.createElement('div');
    list.className = 'task-list';

    taskItems.clear();
    for (const t of tasks) {
      const item = document.createElement('div');
      item.className   = 'task-item ' + t.status;
      item.style.paddingLeft = (12 + t.indent * 0.5) + 'px';

      const icon = document.createElement('span');
      icon.className   = 'task-icon';
      icon.textContent = STATUS_ICON[t.status] ?? '○';

      const text = document.createElement('span');
      text.className   = 'task-text';
      text.textContent = t.text;

      item.appendChild(icon);
      item.appendChild(text);
      list.appendChild(item);
      taskItems.set(t.id, item);
    }
    wrapper.appendChild(list);

    // Log tail.
    loopLogEl = document.createElement('div');
    loopLogEl.className = 'loop-log';
    wrapper.appendChild(loopLogEl);

    messagesEl.appendChild(wrapper);
    scrollBottom();
  }

  function updateTaskItem(taskId, status, current, total) {
    const item = taskItems.get(taskId);
    if (!item) return;
    // Update class.
    item.className = 'task-item ' + status + (status === 'in-progress' ? ' active' : '');
    const icon = item.querySelector('.task-icon');
    if (icon) icon.textContent = STATUS_ICON[status] ?? '○';
    scrollBottom();
  }

  function appendLoopLog(entry) {
    if (!loopLogEl) return;
    // Keep only the last MAX_LOG entries.
    const entries = loopLogEl.querySelectorAll('.loop-log-entry');
    if (entries.length >= MAX_LOG) entries[0].remove();

    const el = document.createElement('div');
    el.className   = 'loop-log-entry';
    el.textContent = entry;
    loopLogEl.appendChild(el);
    loopLogEl.scrollTop = loopLogEl.scrollHeight;
  }

  // ── Boot ───────────────────────────────────────────────────────────────────

  vscode.postMessage({ type: 'ready' });
  promptEl.focus();
</script>
</body>
</html>`;
}

function indexStatsHtml(
    storeId: string,
    totalChunks: number,
    fileSummary: Array<{ filePath: string; chunks: number }>,
    indexState: string
): string {
    const rows = fileSummary
        .sort((a, b) => b.chunks - a.chunks)
        .slice(0, 50)
        .map((f) => `<tr><td>${escHtml(f.filePath)}</td><td>${f.chunks}</td></tr>`)
        .join('\n');

    const tableSection =
        fileSummary.length > 0
            ? `<h3 style="margin:1.5rem 0 .5rem">Top files (${Math.min(fileSummary.length, 50)} of ${fileSummary.length})</h3>
           <table><tr><th>File</th><th>Chunks</th></tr>${rows}</table>`
            : '';

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Punni Index Stats</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
         background: var(--vscode-editor-background); padding: 2rem; }
  h2   { font-size: 1.2rem; margin: 0 0 1rem; }
  h3   { font-size: 1rem; }
  table { border-collapse: collapse; width: 100%; max-width: 800px; }
  td, th { padding: .4rem .8rem; border: 1px solid var(--vscode-panel-border); font-size: .85rem; }
  th { background: var(--vscode-editor-lineHighlightBackground); text-align: left; }
  td:last-child { text-align: right; width: 6rem; }
  footer { margin-top: 1.5rem; opacity: .6; font-size: .8rem; }
</style>
</head>
<body>
  <h2>Punni — Index Stats</h2>
  <table>
    <tr><th>Metric</th><th>Value</th></tr>
    <tr><td>Store</td><td>${escHtml(storeId)}</td></tr>
    <tr><td>Indexed chunks</td><td>${totalChunks}</td></tr>
    <tr><td>Indexed files</td><td>${fileSummary.length}</td></tr>
    <tr><td>Indexer state</td><td>${escHtml(indexState)}</td></tr>
  </table>
  ${tableSection}
  <footer>Punni Phase 1</footer>
</body>
</html>`;
}

function escHtml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
