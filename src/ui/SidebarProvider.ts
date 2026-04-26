import * as vscode from 'vscode';
import type { SessionData } from './rpc.js';

// ── Messages: sidebar webview → extension ─────────────────────────────────────

export type SidebarInMessage =
    | { type: 'sidebarReady' }
    | { type: 'newSession' }
    | { type: 'switchSession'; sessionId: string }
    | { type: 'deleteSession'; sessionId: string }
    | { type: 'renameSession'; sessionId: string; name: string }
    | {
          type: 'sidebarSettingsSave';
          ollamaUrl: string;
          chatModel: string;
          embeddingModel: string;
          qdrantUrl: string;
          qdrantApiKey: string;
      }
    | { type: 'sidebarTestOllama'; url: string }
    | { type: 'sidebarRefreshOllamaModels'; url: string }
    | { type: 'sidebarTestQdrant'; url: string };

// ── Messages: extension → sidebar webview ─────────────────────────────────────

export type SidebarOutMessage =
    | { type: 'sessionsUpdated'; sessions: SessionData[]; activeSessionId: string }
    | { type: 'indexStatsUpdated'; storeId: string; chunks: number; files: number; state: string }
    | { type: 'sidebarSaveResult'; ok: boolean; message?: string }
    | { type: 'sidebarTestResult'; target: 'ollama' | 'qdrant'; ok: boolean; message: string }
    | {
          type: 'settingsLoaded';
          ollamaUrl: string;
          chatModel: string;
          embedModel: string;
          qdrantUrl: string;
          qdrantApiKey: string;
          chatModels?: string[];
          embedModels?: string[];
      }
    | { type: 'ollamaModelsLoaded'; chatModels: string[]; embedModels: string[] }
    | { type: 'switchTab'; tab: 'sessions' | 'stats' | 'settings' };

// ── Provider ──────────────────────────────────────────────────────────────────

export class SidebarProvider implements vscode.WebviewViewProvider {
    static readonly viewId = 'punni.sidebar';

    private view?: vscode.WebviewView;

    constructor(private readonly onMsg: (msg: SidebarInMessage) => void | Promise<void>) {}

    post(msg: SidebarOutMessage): void {
        void this.view?.webview.postMessage(msg);
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _ctx: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ): void {
        this.view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = sidebarHtml();
        webviewView.webview.onDidReceiveMessage((msg: SidebarInMessage) => void this.onMsg(msg));
    }
}

// ── HTML ──────────────────────────────────────────────────────────────────────

function sidebarHtml(): string {
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Punni</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    font-family: var(--vscode-font-family);
    font-size:   var(--vscode-font-size);
    color:       var(--vscode-foreground);
    background:  var(--vscode-sideBar-background, var(--vscode-editor-background));
    display:     flex;
    flex-direction: column;
    height:      100vh;
    overflow:    hidden;
  }

  /* ── Tab bar ── */
  #tab-bar {
    display:     flex;
    border-bottom: 1px solid var(--vscode-panel-border);
    flex-shrink: 0;
  }
  .tab {
    flex:        1;
    padding:     8px 4px;
    background:  transparent;
    border:      none;
    color:       var(--vscode-foreground);
    cursor:      pointer;
    font-size:   11px;
    font-family: inherit;
    opacity:     0.55;
    border-bottom: 2px solid transparent;
  }
  .tab.active { opacity: 1; border-bottom-color: var(--vscode-button-background); }
  .tab:hover  { opacity: 0.85; }

  /* ── Panels ── */
  .tab-panel        { display: none; flex: 1; flex-direction: column; overflow-y: auto; }
  .tab-panel.active { display: flex; }

  /* ── Sessions ── */
  #sessions-panel { gap: 0; }

  .new-session-btn {
    margin:      8px 8px 6px;
    padding:     6px 10px;
    background:  var(--vscode-button-background);
    color:       var(--vscode-button-foreground);
    border:      none;
    border-radius: 3px;
    cursor:      pointer;
    font-size:   12px;
    font-family: inherit;
    flex-shrink: 0;
  }
  .new-session-btn:hover { background: var(--vscode-button-hoverBackground); }

  #session-list { flex: 1; overflow-y: auto; }

  .session-item {
    display:       flex;
    align-items:   center;
    gap:           7px;
    padding:       7px 10px;
    cursor:        pointer;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .session-item:last-child { border-bottom: none; }
  .session-item:hover      { background: var(--vscode-list-hoverBackground); }
  .session-item.active {
    background: var(--vscode-list-activeSelectionBackground);
    color:      var(--vscode-list-activeSelectionForeground);
  }

  .session-dot {
    width: 7px; height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
    background:  transparent;
    border:      1px solid var(--vscode-panel-border);
  }
  .session-item.active .session-dot {
    background:  var(--vscode-button-background);
    border-color: var(--vscode-button-background);
  }

  .session-info { flex: 1; min-width: 0; }

  .session-name {
    font-size:     12px;
    white-space:   nowrap;
    overflow:      hidden;
    text-overflow: ellipsis;
    line-height:   1.4;
  }
  .session-meta {
    font-size:  10px;
    opacity:    0.55;
    margin-top: 1px;
  }
  .session-item.active .session-meta { opacity: 0.75; }

  .session-name-input {
    font-size:   12px;
    font-family: inherit;
    background:  var(--vscode-input-background);
    color:       var(--vscode-input-foreground);
    border:      1px solid var(--vscode-focusBorder);
    border-radius: 2px;
    padding:     1px 4px;
    width:       100%;
    outline:     none;
  }

  .del-btn {
    background:  transparent;
    border:      none;
    color:       var(--vscode-foreground);
    cursor:      pointer;
    font-size:   15px;
    line-height: 1;
    padding:     2px 4px;
    border-radius: 3px;
    opacity:     0;
    flex-shrink: 0;
  }
  .session-item:hover .del-btn,
  .session-item.active .del-btn { opacity: 0.45; }
  .del-btn:hover { opacity: 1 !important; color: var(--vscode-inputValidation-errorForeground, #f48771); }

  /* ── Stats ── */
  #stats-panel { padding: 12px; gap: 0; }

  .stat-row {
    display:         flex;
    justify-content: space-between;
    align-items:     center;
    padding:         6px 0;
    border-bottom:   1px solid var(--vscode-panel-border);
    font-size:       12px;
    gap:             8px;
  }
  .stat-row:last-child { border-bottom: none; }
  .stat-label          { opacity: 0.65; flex-shrink: 0; }
  .stat-value          { font-family: var(--vscode-editor-font-family, monospace); text-align: right; word-break: break-all; }

  .state-pill {
    font-size:    10px;
    padding:      2px 7px;
    border-radius: 10px;
    background:   var(--vscode-badge-background);
    color:        var(--vscode-badge-foreground);
  }
  .state-pill.indexing { background: rgba(80,140,255,.2);   color: var(--vscode-textLink-foreground); }
  .state-pill.idle     { background: rgba(115,201,145,.15); color: var(--vscode-testing-iconPassed, #73c991); }
  .state-pill.error    { background: rgba(244,135,113,.15); color: var(--vscode-inputValidation-errorForeground, #f48771); }
  .state-pill.paused   { background: rgba(204,167,0,.15);   color: #cca700; }

  /* ── Settings ── */
  #settings-panel { padding: 12px 12px 20px; }

  .s-section {
    font-size:      10px;
    text-transform: uppercase;
    letter-spacing: .06em;
    opacity:        0.5;
    margin:         16px 0 8px;
    padding-bottom: 4px;
    border-bottom:  1px solid var(--vscode-panel-border);
  }
  .s-section:first-child { margin-top: 0; }

  label {
    display:   block;
    font-size: 11px;
    opacity:   0.75;
    margin:    8px 0 3px;
  }

  .row       { display: flex; gap: 5px; }
  .row input { flex: 1; min-width: 0; }

  input[type="text"],
  input[type="password"],
  input[type="url"],
  select {
    width:        100%;
    background:   var(--vscode-input-background);
    color:        var(--vscode-input-foreground);
    border:       1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 3px;
    padding:      4px 7px;
    font-family:  inherit;
    font-size:    12px;
    outline:      none;
  }
  input:focus { border-color: var(--vscode-focusBorder); }
  select:focus { border-color: var(--vscode-focusBorder); }

  .test-btn {
    padding:      4px 9px;
    border-radius: 3px;
    border:       1px solid var(--vscode-button-secondaryBorder, var(--vscode-panel-border));
    background:   transparent;
    color:        var(--vscode-foreground);
    cursor:       pointer;
    font-size:    11px;
    font-family:  inherit;
    white-space:  nowrap;
    flex-shrink:  0;
  }
  .test-btn:hover { opacity: 0.85; }

  .status-line {
    font-size:  10px;
    margin-top: 3px;
    min-height: 13px;
    opacity:    0.8;
  }
  .status-line.ok    { color: var(--vscode-testing-iconPassed, #73c991); }
  .status-line.error { color: var(--vscode-inputValidation-errorForeground, #f48771); }

  .save-btn {
    display:    block;
    width:      100%;
    margin-top: 14px;
    padding:    7px;
    border-radius: 3px;
    border:     none;
    background: var(--vscode-button-background);
    color:      var(--vscode-button-foreground);
    cursor:     pointer;
    font-size:  12px;
    font-family: inherit;
  }
  .save-btn:hover { background: var(--vscode-button-hoverBackground); }

  #save-result {
    margin-top: 6px;
    font-size:  11px;
    min-height: 15px;
  }
  #save-result.ok    { color: var(--vscode-testing-iconPassed, #73c991); }
  #save-result.error { color: var(--vscode-inputValidation-errorForeground, #f48771); }

  .hint {
    font-size:  10px;
    opacity:    0.45;
    margin-top: 6px;
    line-height: 1.4;
  }

  .model-input {
    margin-top: 6px;
  }

  .hidden {
    display: none;
  }
</style>
</head>
<body>

<div id="tab-bar">
  <button class="tab active" data-tab="sessions">Sessions</button>
  <button class="tab"        data-tab="stats">Stats</button>
  <button class="tab"        data-tab="settings">Settings</button>
</div>

<!-- Sessions -->
<div id="sessions-panel" class="tab-panel active">
  <button class="new-session-btn" id="new-btn">+ New Session</button>
  <div id="session-list"></div>
</div>

<!-- Stats -->
<div id="stats-panel" class="tab-panel">
  <div class="stat-row"><span class="stat-label">Store</span>  <span class="stat-value" id="s-store">—</span></div>
  <div class="stat-row"><span class="stat-label">Chunks</span> <span class="stat-value" id="s-chunks">—</span></div>
  <div class="stat-row"><span class="stat-label">Files</span>  <span class="stat-value" id="s-files">—</span></div>
  <div class="stat-row"><span class="stat-label">State</span>  <span class="stat-value"><span id="s-state" class="state-pill">—</span></span></div>
</div>

<!-- Settings -->
<div id="settings-panel" class="tab-panel">
  <div class="s-section">Ollama</div>
  <label>Base URL</label>
  <div class="row">
    <input id="ollama-url" type="url" placeholder="http://localhost:11434">
    <button class="test-btn" id="test-ollama">Test</button>
    <button class="test-btn" id="refresh-ollama-models">Refresh Models</button>
  </div>
  <div class="status-line" id="ollama-status"></div>

  <label>Chat Model</label>
  <select id="chat-model-select"></select>
  <input id="chat-model-input" class="model-input hidden" type="text" placeholder="llama3.1:8b-instruct-q4_K_M">

  <label>Embedding Model</label>
  <select id="embed-model-select"></select>
  <input id="embed-model-input" class="model-input hidden" type="text" placeholder="nomic-embed-text">

  <div class="s-section">Qdrant</div>
  <label>Base URL <span style="opacity:.5">(empty = in-memory)</span></label>
  <div class="row">
    <input id="qdrant-url" type="url" placeholder="http://localhost:6333">
    <button class="test-btn" id="test-qdrant">Test</button>
  </div>
  <div class="status-line" id="qdrant-status"></div>

  <label>API Key <span style="opacity:.5">(optional)</span></label>
  <input id="qdrant-key" type="password" placeholder="Leave empty if not required">

  <button class="save-btn" id="save-btn">Save Settings</button>
  <div id="save-result"></div>
  <p class="hint">Reload window after saving to apply changes.</p>
</div>

<script>
  const vscode = acquireVsCodeApi();

  // ── Tab switching ──────────────────────────────────────────────────────────
  document.getElementById('tab-bar').addEventListener('click', e => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab + '-panel').classList.add('active');
  });

  // ── Sessions ───────────────────────────────────────────────────────────────
  document.getElementById('new-btn').addEventListener('click', () => {
    vscode.postMessage({ type: 'newSession' });
  });

  function renderSessions(sessions, activeId) {
    const list = document.getElementById('session-list');
    list.innerHTML = '';
    for (const s of sessions) {
      const item = document.createElement('div');
      item.className = 'session-item' + (s.id === activeId ? ' active' : '');
      item.dataset.id = s.id;

      const dot = document.createElement('div');
      dot.className = 'session-dot';

      const info = document.createElement('div');
      info.className = 'session-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'session-name';
      nameEl.textContent = s.name;
      nameEl.title = 'Double-click to rename';
      nameEl.addEventListener('dblclick', ev => {
        ev.stopPropagation();
        startRename(nameEl, s);
      });

      const meta = document.createElement('div');
      meta.className = 'session-meta';
      meta.textContent = s.messages.length + ' msg · ' + relTime(s.createdAt);

      info.append(nameEl, meta);

      const del = document.createElement('button');
      del.className = 'del-btn';
      del.textContent = '×';
      del.title = 'Delete session';
      del.addEventListener('click', ev => {
        ev.stopPropagation();
        vscode.postMessage({ type: 'deleteSession', sessionId: s.id });
      });

      item.append(dot, info, del);
      item.addEventListener('click', () => {
        vscode.postMessage({ type: 'switchSession', sessionId: s.id });
      });

      list.appendChild(item);
    }
  }

  function startRename(nameEl, session) {
    const input = document.createElement('input');
    input.className = 'session-name-input';
    input.value = session.name;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    const commit = () => {
      const name = input.value.trim() || session.name;
      vscode.postMessage({ type: 'renameSession', sessionId: session.id, name });
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter')  { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { input.replaceWith(nameEl); }
    });
  }

  function relTime(ts) {
    const d = Date.now() - ts;
    if (d < 60e3)    return 'just now';
    if (d < 3600e3)  return Math.floor(d / 60e3)    + 'm ago';
    if (d < 86400e3) return Math.floor(d / 3600e3)  + 'h ago';
    return               Math.floor(d / 86400e3) + 'd ago';
  }

  // ── Stats ──────────────────────────────────────────────────────────────────
  function updateStats(d) {
    document.getElementById('s-store').textContent  = d.storeId;
    document.getElementById('s-chunks').textContent = d.chunks.toLocaleString();
    document.getElementById('s-files').textContent  = d.files.toLocaleString();
    const el = document.getElementById('s-state');
    el.textContent = d.state;
    el.className   = 'state-pill ' + d.state;
  }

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
    if (!select.classList.contains('hidden')) {
      return select.value.trim();
    }
    return input.value.trim();
  }

  // ── Settings ───────────────────────────────────────────────────────────────
  document.getElementById('test-ollama').addEventListener('click', () => {
    const url = document.getElementById('ollama-url').value.trim();
    document.getElementById('ollama-status').textContent = 'Testing…';
    document.getElementById('ollama-status').className   = 'status-line';
    vscode.postMessage({ type: 'sidebarTestOllama', url });
  });

  document.getElementById('refresh-ollama-models').addEventListener('click', () => {
    const url = document.getElementById('ollama-url').value.trim();
    document.getElementById('ollama-status').textContent = 'Refreshing model list…';
    document.getElementById('ollama-status').className   = 'status-line';
    vscode.postMessage({ type: 'sidebarRefreshOllamaModels', url });
  });

  document.getElementById('test-qdrant').addEventListener('click', () => {
    const url = document.getElementById('qdrant-url').value.trim();
    document.getElementById('qdrant-status').textContent = 'Testing…';
    document.getElementById('qdrant-status').className   = 'status-line';
    vscode.postMessage({ type: 'sidebarTestQdrant', url });
  });

  document.getElementById('save-btn').addEventListener('click', () => {
    vscode.postMessage({
      type:           'sidebarSettingsSave',
      ollamaUrl:      document.getElementById('ollama-url').value.trim(),
      chatModel:      getModelValue('chat'),
      embeddingModel: getModelValue('embed'),
      qdrantUrl:      document.getElementById('qdrant-url').value.trim(),
      qdrantApiKey:   document.getElementById('qdrant-key').value,
    });
  });

  // ── Extension → sidebar ────────────────────────────────────────────────────
  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'sessionsUpdated':
        renderSessions(data.sessions, data.activeSessionId);
        break;
      case 'indexStatsUpdated':
        updateStats(data);
        break;
      case 'sidebarTestResult': {
        const el = document.getElementById(
          data.target === 'ollama' ? 'ollama-status' : 'qdrant-status'
        );
        el.textContent = (data.ok ? '✓ ' : '✗ ') + data.message;
        el.className   = 'status-line ' + (data.ok ? 'ok' : 'error');
        break;
      }
      case 'sidebarSaveResult': {
        const el = document.getElementById('save-result');
        el.textContent = data.ok ? '✓ Saved successfully.' : '✗ ' + (data.message ?? 'Failed.');
        el.className   = data.ok ? 'ok' : 'error';
        break;
      }
      case 'settingsLoaded':
        document.getElementById('ollama-url').value  = data.ollamaUrl    ?? '';
        document.getElementById('qdrant-url').value  = data.qdrantUrl    ?? '';
        document.getElementById('qdrant-key').value  = data.qdrantApiKey ?? '';
        setModelOptions('chat', data.chatModels ?? [], data.chatModel ?? '');
        setModelOptions('embed', data.embedModels ?? [], data.embedModel ?? '');
        break;
      case 'ollamaModelsLoaded':
        setModelOptions('chat', data.chatModels ?? [], getModelValue('chat'));
        setModelOptions('embed', data.embedModels ?? [], getModelValue('embed'));
        break;
      case 'switchTab': {
        const btn = document.querySelector('.tab[data-tab="' + data.tab + '"]');
        if (btn) btn.click();
        break;
      }
    }
  });

  // ── Boot ───────────────────────────────────────────────────────────────────
  vscode.postMessage({ type: 'sidebarReady' });
</script>
</body>
</html>`;
}
