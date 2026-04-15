# Punni — Phase 1 Implementation Plan

> Task checklist driving Phase 1 implementation. Structured to be consumable by
> **Loop Agent mode** once M6 lands. Grouped by milestone per [`docs/SPEC.md §14`](../docs/SPEC.md#14-milestones--roadmap).
> No dates — mark `- [x]` as each task verifies complete.

---

## Cross-cutting / Infrastructure

- [ ] Add `vitest.config.ts` with `test/unit/**` includes and coverage reporter
- [ ] Add `.eslintrc.json` (TypeScript + recommended rules)
- [ ] Add `.prettierrc` (match tsconfig style)
- [ ] Add `.github/workflows/ci.yml` — lint, typecheck, build, test on push + PR
- [ ] Add `.vscode/launch.json` with **Run Extension** + **Extension Tests** configs
- [ ] Add `.vscode/settings.json` with editor defaults
- [ ] Add `media/icon.svg` (activity-bar icon) + `media/icon.png` (marketplace)
- [ ] Run `npm install` and verify lockfile commits cleanly
- [ ] Verify `npm run typecheck` passes on scaffold
- [ ] Verify `npm run build` produces `out/extension.js`

---

## M1 — Scaffold + Ollama Health

- [ ] Implement `src/config/Settings.ts` — typed wrapper over `vscode.workspace.getConfiguration('punni')`
- [ ] Implement `src/logging/channels.ts` — expose `Punni`, `Punni: Indexing`, `Punni: Agent`, `Punni: Loop Agent`, `Punni: Audit`
- [ ] Implement `src/util/retry.ts` — exponential backoff helper (250 ms → 30 s, max 5)
- [ ] Implement `OllamaProvider.healthCheck()` — GET `/api/tags`, report latency
- [ ] Implement `OllamaProvider.listChatModels()` — parse `/api/tags`, filter chat-capable
- [ ] Implement `OllamaProvider.listEmbeddingModels()` — parse `/api/tags`, filter embedders
- [ ] Wire `Punni: Open Chat` to create & reveal the webview panel
- [ ] Implement status-bar item showing current mode + Ollama health dot
- [ ] Verify F5 Extension Host loads the activity-bar icon
- [ ] Verify `Punni: Show Index Stats` surfaces placeholder content

---

## M2 — Ask Mode + Fallback RAG

### Providers & util
- [ ] Implement `OllamaProvider.chat()` — POST `/api/chat` with `stream: true`, yield `ChatDelta`
- [ ] Implement `OllamaProvider.embed()` — POST `/api/embeddings`, batch size 16
- [ ] Implement `src/util/ignore.ts` — `.gitignore` + `.punniignore` + hard defaults
- [ ] Implement `src/util/hash.ts` — SHA-256 + stable-ID generator
- [ ] Implement `src/util/tokens.ts` — char→token estimator (~4 chars/token)

### Chunker
- [ ] Implement sliding-window chunker (1500 chars, 150 overlap)
- [ ] Implement Markdown heading-aware chunker (parent-heading prefix)
- [ ] Implement AST-aware chunker via `web-tree-sitter` (function/class boundaries)
- [ ] Handle oversized chunks (split) and tiny files (single chunk)
- [ ] Skip binary files (null-byte detection) and files > 500 KB
- [ ] Unit tests: sliding-window boundaries
- [ ] Unit tests: Markdown heading path preservation
- [ ] Unit tests: AST chunking on a small TypeScript fixture

### Fallback store
- [ ] Implement `Embedder` — batched calls with retry
- [ ] Implement `InMemoryStore` matrix upsert/search/delete
- [ ] Implement `BM25Index` (k1=1.5, b=0.75)
- [ ] Implement hybrid ranking with configurable `{cosine, bm25, rg}` weights
- [ ] Implement `Persistence` — append-only writes to `globalStorageUri/fallback/<hash>/`
- [ ] Implement compaction every 500 mutations
- [ ] Implement LRU eviction when `maxChunks` exceeded
- [ ] Unit tests: `BM25Index` (TF/IDF, query scoring)
- [ ] Unit tests: `InMemoryStore` upsert → search → delete round-trip
- [ ] Unit tests: Persistence round-trip

### Retriever
- [ ] Implement vector top-K search
- [ ] Implement MMR diversification (λ=0.5)
- [ ] Implement ripgrep lexical overlay
- [ ] Implement `ContextBuilder` — trim to `maxContextTokens`, add delimiters
- [ ] Unit tests: MMR diversity behavior
- [ ] Unit tests: ContextBuilder token-budget trimming

### UI
- [ ] Scaffold webview HTML + Vite + Preact entry
- [ ] Implement `ChatPanel` root component
- [ ] Implement `ModeSwitcher` with 4 modes (Ask active; others disabled till later milestones)
- [ ] Implement `MessageList` with streaming renderer
- [ ] Implement typed `rpc.ts` bridge (postMessage)
- [ ] Implement clickable citation → `vscode.window.showTextDocument(uri, {selection})`
- [ ] Verify streaming tokens land in UI smoothly

### Mode
- [ ] Implement `ModeRouter` dispatch
- [ ] Implement **Ask mode** end-to-end (retrieve → chat → stream → cite)
- [ ] Reject LLM tool-calls in Ask mode with synthetic error + re-prompt
- [ ] Manual E2E: install Ollama, pull `llama3.1:8b` + `nomic-embed-text`, ask a real question, verify cited sources

---

## M3 — Qdrant + Indexer

### Qdrant
- [ ] Implement `QdrantStore.ensureCollection()` — probe dim via `embed("probe")`, create if missing
- [ ] Implement payload index on `filePath`
- [ ] Implement `QdrantStore.upsert()` — batched (64 points)
- [ ] Implement `QdrantStore.search()` — with optional `filePath` filter
- [ ] Implement `QdrantStore.delete()` — by filter
- [ ] Implement `QdrantStore.healthCheck()`
- [ ] Implement workspace-hash → `<prefix>-<hash>` collection name

### Indexer
- [ ] Implement `vscode.workspace.createFileSystemWatcher` subscription
- [ ] Implement chokidar fallback for repos > 10 000 files
- [ ] Implement 500 ms per-file debounce
- [ ] Implement concurrency limiter (default 4)
- [ ] Implement chunk-diff against existing Qdrant payloads (skip / re-embed / delete)
- [ ] Implement rename = delete + create
- [ ] Implement backpressure: pause on Ollama down, resume on recovery
- [ ] Implement in-memory event queue with 10 000-event cap + "full reindex required" flag
- [ ] Implement dim-mismatch detection → prompt user to reindex
- [ ] Wire `Punni: Rebuild Index` command
- [ ] Wire `Punni: Show Index Stats` command (per-workspace counters webview)
- [ ] Implement status bar progress: `Indexing (N / M) …` / `Indexed` / `Paused` / `Error`

### Tests
- [ ] Integration test: create → modify → delete file reflected in Qdrant
- [ ] Integration test: rename file reflected in Qdrant
- [ ] Integration test: dim change triggers full reindex prompt
- [ ] Manual E2E: index a 10 k-file repo, ask a question, cite the right file

---

## M4 — Agent Mode + Tool Runtime

### Security primitives
- [ ] Implement `Sandbox` — absolute-path resolution + workspace-descendant check (with symlink resolution)
- [ ] Implement `PermissionManager` — states: allow-once / allow-session / always-allow / deny / always-deny
- [ ] Persist always-allow / always-deny to `workspaceState`
- [ ] Surface decisions in `Punni: Audit` output channel (one JSON line per invocation)

### Tool runtime
- [ ] Implement `ToolRuntime.run(call, { bypass })` — schema validate → permission check → execute → structured result
- [ ] Load tool schemas from `src/tools/schemas/*.json` at activation
- [ ] Implement iteration cap with user-pause UX

### Tools
- [ ] Implement `read_file` (path, optional startLine/endLine)
- [ ] Implement `write_file` (path, content)
- [ ] Implement `edit_file` (path, oldString, newString, replaceAll)
- [ ] Implement `list_directory` (path, recursive?, maxDepth?)
- [ ] Implement `search_codebase` (ripgrep JSON output parser)
- [ ] Implement `run_terminal_command` (integrated terminal + captured stdout/stderr/exitCode, timeoutMs)
- [ ] Implement `rag_query` (returns top-N chunks as structured result)

### UI
- [ ] Implement `ToolCard` component (name, args preview, Allow / Allow-session / Deny / Always-allow)
- [ ] Expand into collapsible result panel post-execution
- [ ] Render tool errors inline with actionable retry button

### Agent Orchestrator
- [ ] Implement tool-calling loop (LLM → tool dispatch → tool result → LLM → terminal)
- [ ] Buffer partial tool-call JSON until complete before dispatch
- [ ] Respect `punni.agent.maxIterations`
- [ ] Wire **Agent** mode into `ModeSwitcher`

### Tests
- [ ] Unit tests: `PermissionManager` state transitions
- [ ] Unit tests: `Sandbox` escape attempts (`..`, symlinks, absolute outside workspace)
- [ ] Integration test: agent writes a file after Allow; denied on Deny
- [ ] Integration test: iteration cap triggers pause UI

---

## M5 — Plan Mode

- [ ] Define `Plan` JSON schema: `{title, context, steps[{id, description, files_touched, verification}], risks, open_questions}`
- [ ] Write Plan-mode system prompt
- [ ] Implement structured-output parser with one repair-retry on invalid JSON
- [ ] Implement `PlanRenderer` webview component (numbered steps, risks panel)
- [ ] Implement **Save as Markdown** action — emits a Loop-Agent-compatible task file (with `- [ ]` tasks)
- [ ] Wire **Plan** mode into `ModeSwitcher`
- [ ] Unit tests: plan parser happy path + repair path
- [ ] Manual E2E: Plan a small feature → Save → open file → verify checkboxes present

---

## M6 — Loop Agent Mode

### Parser / Writer / Walker
- [ ] Implement `tasklist/Parser` via `markdown-it` + `markdown-it-task-lists`
- [ ] Handle `- [ ]`, `- [x]`, `- [~]`, `*`-bullets, and numbered variants
- [ ] Parse nested tasks preserving document order
- [ ] Extract sub-bullet acceptance criteria + preceding heading path
- [ ] Implement `tasklist/Walker` — depth-first pre-order iteration
- [ ] Implement `tasklist/Writer` — atomic single-line replacement + temp-file rename
- [ ] Implement optional timestamp comment on completed lines
- [ ] Implement optional sibling progress log `<file>.progress.md`
- [ ] Unit tests: Parser on all checkbox variants
- [ ] Unit tests: Walker ordering + parent-completion rule
- [ ] Unit tests: Writer atomicity (crash-during-write simulation)

### Arming + bypass
- [ ] Implement task-file picker (filtered `**/*.md`, remembers last choice per workspace)
- [ ] Implement **blocking** confirmation modal (path, task count, bold warning, maxIterations/allowedCommandsOverride toggles)
- [ ] Implement session-scoped `loopAgent.bypassArmed` flag (never persisted)
- [ ] Disarm on finish / Stop / extension deactivate / workspace change
- [ ] Show persistent status-bar "Loop Agent armed" badge while active
- [ ] Verify bypass **never** overrides denylist or sandbox

### Guardrails
- [ ] Implement command allowlist check (first token, or `git <subcommand>`)
- [ ] Implement command denylist substring check (wins ties)
- [ ] Implement iteration caps (`maxIterations`, `maxIterationsPerTask`)
- [ ] Implement consecutive-failure threshold (≥ 3 pauses loop)
- [ ] Implement external-edit detection (mtime + hash before writeback)
- [ ] Implement on-failure policy (retry once → `[!]` marker → pause OR continue per config)

### Loop engine
- [ ] Implement iteration loop: parse → pick next → plan → execute → verify → writeback → repeat
- [ ] Implement verify step (LLM evaluates task completion)
- [ ] Implement progress persistence to `globalStorageUri` for crash-resume
- [ ] Wire `Punni: Start Loop Agent` and `Punni: Stop Loop Agent`

### UI
- [ ] Implement `TaskList` webview component (mirror of checklist + current spinner + step count)
- [ ] Implement recent-log tail (last ~10 tool invocations)
- [ ] Implement Stop button that cleanly disarms bypass

### Tests
- [ ] Integration test: 3-task file runs green end-to-end
- [ ] Integration test: denylist command pauses loop
- [ ] Integration test: 3 consecutive verification failures pause loop
- [ ] Integration test: external edit mid-run triggers reload prompt
- [ ] Integration test: extension deactivation clears bypass
- [ ] Manual E2E: run `docs/SPEC.md` Appendix C example task file against a demo repo

---

## M7 — Polish + Marketplace

- [ ] Finalize `media/icon.svg` / `media/icon.png` artwork
- [ ] Write `docs/DEV.md` — local dev guide (Ollama install, models to pull, F5 flow, Qdrant docker-compose snippet)
- [ ] Write `CHANGELOG.md` (Keep a Changelog format)
- [ ] Update `README.md` with screenshots / GIFs of each mode
- [ ] Implement `Reranker` no-op interface (reserved extensibility hook)
- [ ] Implement `telemetry/noop.ts` (ensure no outbound calls)
- [ ] ESLint + Prettier clean across all source
- [ ] Hit coverage targets per SPEC §13.1
- [ ] Package with `vsce package` → `punni-0.1.0.vsix`
- [ ] Tag release `v0.1.0`
- [ ] Fill marketplace metadata (publisher, categories, keywords, badges)
- [ ] Smoke-install the VSIX in a fresh VS Code profile and run all 4 modes

---

## Exit criteria for Phase 1

- [ ] All items above checked
- [ ] VSIX installs cleanly on a fresh VS Code profile
- [ ] Ask / Agent / Plan / Loop Agent all demonstrably work end-to-end against local Ollama + local Qdrant
- [ ] Fallback mode (no Qdrant) also demonstrably works for Ask, Agent, Loop Agent
- [ ] No outbound network calls except to configured Ollama / Qdrant endpoints
- [ ] Documentation in `docs/` covers install, use, and troubleshooting
