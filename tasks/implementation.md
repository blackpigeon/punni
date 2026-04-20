# Punni — Phase 1 Implementation Plan

> Task checklist driving Phase 1 implementation. Structured to be consumable by
> **Loop Agent mode** once M6 lands. Grouped by milestone per [`docs/SPEC.md §14`](../docs/SPEC.md#14-milestones--roadmap).
> No dates — mark `- [x]` as each task verifies complete.

---

## Cross-cutting / Infrastructure

- [x] Add `vitest.config.ts` with `test/unit/**` includes and coverage reporter
- [x] Add `.eslintrc.json` (TypeScript + recommended rules)
- [x] Add `.prettierrc` (match tsconfig style)
- [x] Add `.github/workflows/ci.yml` — lint, typecheck, build, test on push + PR
- [x] Add `.vscode/launch.json` with **Run Extension** + **Extension Tests** configs
- [x] Add `.vscode/settings.json` with editor defaults
- [x] Add `media/icon.svg` (activity-bar icon) + `media/icon.png` (marketplace)
- [x] Run `npm install` and verify lockfile commits cleanly
- [x] Verify `npm run typecheck` passes on scaffold
- [x] Verify `npm run build` produces `out/extension.js`

---

## M1 — Scaffold + Ollama Health

- [x] Implement `src/config/Settings.ts` — typed wrapper over `vscode.workspace.getConfiguration('punni')`
- [x] Implement `src/logging/channels.ts` — expose `Punni`, `Punni: Indexing`, `Punni: Agent`, `Punni: Loop Agent`, `Punni: Audit`
- [x] Implement `src/util/retry.ts` — exponential backoff helper (250 ms → 30 s, max 5)
- [x] Implement `OllamaProvider.healthCheck()` — GET `/api/tags`, report latency
- [x] Implement `OllamaProvider.listChatModels()` — parse `/api/tags`, filter chat-capable
- [x] Implement `OllamaProvider.listEmbeddingModels()` — parse `/api/tags`, filter embedders
- [x] Wire `Punni: Open Chat` to create & reveal the webview panel
- [x] Implement status-bar item showing current mode + Ollama health dot
- [x] Verify F5 Extension Host loads the activity-bar icon
- [x] Verify `Punni: Show Index Stats` surfaces placeholder content

---

## M2 — Ask Mode + Fallback RAG

### Providers & util
- [x] Implement `OllamaProvider.chat()` — POST `/api/chat` with `stream: true`, yield `ChatDelta`
- [x] Implement `OllamaProvider.embed()` — POST `/api/embed` (batch) + `/api/embeddings` fallback
- [x] Implement `src/util/ignore.ts` — `.gitignore` + `.punniignore` + hard defaults
- [x] Implement `src/util/hash.ts` — SHA-256 + stable-ID generator
- [x] Implement `src/util/tokens.ts` — char→token estimator (~4 chars/token)

### Chunker
- [x] Implement sliding-window chunker (1500 chars, 150 overlap)
- [x] Implement Markdown heading-aware chunker (parent-heading prefix)
- [x] Implement structural chunker via regex symbol-boundary detection (TS/JS/Py/Go/Rust/…)
- [x] Handle oversized chunks (split) and tiny files (single chunk)
- [x] Skip binary files (null-byte detection) and files > 500 KB
- [x] Unit tests: sliding-window boundaries
- [x] Unit tests: Markdown heading path preservation
- [x] Unit tests: AST/structural chunking on TypeScript and Python fixtures

### Fallback store
- [x] Implement `Embedder` — batched calls with retry
- [x] Implement `InMemoryStore` matrix upsert/search/delete
- [x] Implement `BM25Index` (k1=1.5, b=0.75)
- [x] Implement hybrid ranking with configurable `{cosine, bm25, rg}` weights
- [x] Implement `Persistence` — append-only writes to `globalStorageUri/fallback/<hash>/`
- [x] Implement compaction every 500 mutations
- [x] Implement LRU eviction when `maxChunks` exceeded
- [x] Unit tests: `BM25Index` (TF/IDF, query scoring)
- [x] Unit tests: `InMemoryStore` upsert → search → delete round-trip
- [ ] Unit tests: Persistence round-trip

### Retriever
- [x] Implement vector top-K search
- [x] Implement MMR diversification (λ=0.5)
- [ ] Implement ripgrep lexical overlay
- [x] Implement `ContextBuilder` — trim to `maxContextTokens`, add delimiters
- [x] Unit tests: MMR diversity behavior
- [x] Unit tests: ContextBuilder token-budget trimming

### UI
- [x] Scaffold webview HTML (vanilla JS; Vite+Preact deferred to M7 polish)
- [x] Implement `ChatPanel` root component
- [x] Implement `ModeSwitcher` with 4 modes (Ask active; Agent/Plan/Loop disabled)
- [x] Implement `MessageList` with streaming renderer
- [x] Implement typed `rpc.ts` bridge (postMessage)
- [x] Implement clickable citation → `vscode.window.showTextDocument(uri, {selection})`
- [ ] Verify streaming tokens land in UI smoothly

### Mode
- [x] Implement `ModeRouter` dispatch
- [x] Implement **Ask mode** end-to-end (retrieve → chat → stream → cite)
- [x] Reject LLM tool-calls in Ask mode with log warning + skip
- [ ] Manual E2E: install Ollama, pull `llama3.1:8b` + `nomic-embed-text`, ask a real question, verify cited sources

---

## M3 — Qdrant + Indexer

### Qdrant
- [x] Implement `QdrantStore.ensureCollection()` — probe dim via `embed("probe")`, create if missing
- [x] Implement payload index on `filePath`
- [x] Implement `QdrantStore.upsert()` — batched (64 points)
- [x] Implement `QdrantStore.search()` — with optional `filePath` filter
- [x] Implement `QdrantStore.delete()` — by filter
- [x] Implement `QdrantStore.healthCheck()`
- [x] Implement workspace-hash → `<prefix>-<hash>` collection name

### Indexer
- [x] Implement `vscode.workspace.createFileSystemWatcher` subscription
- [x] Implement chokidar fallback for repos > 10 000 files
- [x] Implement 500 ms per-file debounce
- [x] Implement concurrency limiter (default 4)
- [x] Implement chunk-diff against existing Qdrant payloads (skip / re-embed / delete)
- [x] Implement rename = delete + create
- [x] Implement backpressure: pause on Ollama down, resume on recovery
- [x] Implement in-memory event queue with 10 000-event cap + "full reindex required" flag
- [x] Implement dim-mismatch detection → prompt user to reindex
- [x] Wire `Punni: Rebuild Index` command
- [x] Wire `Punni: Show Index Stats` command (per-workspace counters webview)
- [x] Implement status bar progress: `Indexing (N / M) …` / `Indexed` / `Paused` / `Error`

### Tests
- [x] Integration test: create → modify → delete file reflected in Qdrant
- [x] Integration test: rename file reflected in Qdrant
- [ ] Integration test: dim change triggers full reindex prompt
- [ ] Manual E2E: index a 10 k-file repo, ask a question, cite the right file

---

## M4 — Agent Mode + Tool Runtime

### Security primitives
- [x] Implement `Sandbox` — absolute-path resolution + workspace-descendant check (with symlink resolution)
- [x] Implement `PermissionManager` — states: allow-once / allow-session / always-allow / deny / always-deny
- [x] Persist always-allow / always-deny to `workspaceState`
- [x] Surface decisions in `Punni: Audit` output channel (one JSON line per invocation)

### Tool runtime
- [x] Implement `ToolRuntime.run(call, { bypass })` — schema validate → permission check → execute → structured result
- [x] Load tool schemas from `src/tools/schemas/*.json` at activation
- [x] Implement iteration cap with user-pause UX

### Tools
- [x] Implement `read_file` (path, optional startLine/endLine)
- [x] Implement `write_file` (path, content)
- [x] Implement `edit_file` (path, oldString, newString, replaceAll)
- [x] Implement `list_directory` (path, recursive?, maxDepth?)
- [x] Implement `search_codebase` (ripgrep JSON output parser)
- [x] Implement `run_terminal_command` (integrated terminal + captured stdout/stderr/exitCode, timeoutMs)
- [x] Implement `rag_query` (returns top-N chunks as structured result)

### UI
- [x] Implement `ToolCard` component (name, args preview, Allow / Allow-session / Deny / Always-allow)
- [x] Expand into collapsible result panel post-execution
- [ ] Render tool errors inline with actionable retry button

### Agent Orchestrator
- [x] Implement tool-calling loop (LLM → tool dispatch → tool result → LLM → terminal)
- [x] Buffer partial tool-call JSON until complete before dispatch
- [x] Respect `punni.agent.maxIterations`
- [x] Wire **Agent** mode into `ModeSwitcher`

### Tests
- [x] Unit tests: `PermissionManager` state transitions
- [x] Unit tests: `Sandbox` escape attempts (`..`, symlinks, absolute outside workspace)
- [ ] Integration test: agent writes a file after Allow; denied on Deny
- [ ] Integration test: iteration cap triggers pause UI

---

## M5 — Plan Mode

- [x] Define `Plan` JSON schema: `{title, context, steps[{id, description, files_touched, verification}], risks, open_questions}`
- [x] Write Plan-mode system prompt
- [x] Implement structured-output parser with one repair-retry on invalid JSON
- [x] Implement `PlanRenderer` webview component (numbered steps, risks panel)
- [x] Implement **Save as Markdown** action — emits a Loop-Agent-compatible task file (with `- [ ]` tasks)
- [x] Wire **Plan** mode into `ModeSwitcher`
- [x] Unit tests: plan parser happy path + repair path
- [ ] Manual E2E: Plan a small feature → Save → open file → verify checkboxes present

---

## M6 — Loop Agent Mode

### Parser / Writer / Walker
- [x] Implement `tasklist/Parser` — regex-based (no external deps; covers all variants)
- [x] Handle `- [ ]`, `- [x]`, `- [~]`, `- [!]`, `*`-bullets, and numbered variants
- [x] Parse nested tasks preserving document order
- [x] Extract sub-bullet acceptance criteria + preceding heading path
- [x] Implement `tasklist/Walker` — depth-first pre-order iteration
- [x] Implement `tasklist/Writer` — atomic single-line replacement + temp-file rename
- [x] Implement optional timestamp comment on completed lines
- [x] Implement optional sibling progress log `<file>.progress.md`
- [ ] Unit tests: Parser on all checkbox variants
- [ ] Unit tests: Walker ordering + parent-completion rule
- [ ] Unit tests: Writer atomicity (crash-during-write simulation)

### Arming + bypass
- [x] Implement task-file picker (filtered `**/*.md`, remembers last choice per workspace)
- [x] Implement **blocking** confirmation modal (path, task count, bold warning, maxIterations info)
- [x] Implement session-scoped `loopAgent.bypassArmed` flag (never persisted)
- [x] Disarm on finish / Stop / extension deactivate
- [x] Show persistent status-bar "Loop Agent armed" badge while active
- [x] Verify bypass **never** overrides denylist or sandbox (bypass=true skips prompt; always-deny still blocks)

### Guardrails
- [x] Implement command allowlist check (first token, or `git <subcommand>`)
- [x] Implement command denylist substring check (wins ties)
- [x] Implement iteration caps (`maxIterations`, `maxIterationsPerTask`)
- [x] Implement consecutive-failure threshold (≥ 3 pauses loop)
- [x] Implement external-edit detection (line-content check before writeback)
- [x] Implement on-failure policy (`[!]` marker → pause OR continue per `continueOnFailure` config)

### Loop engine
- [x] Implement iteration loop: parse → pick next → execute → verify → writeback → repeat
- [x] Implement verify step (LLM evaluates task completion)
- [x] Implement progress persistence to `globalStorageUri` for crash-resume
- [x] Wire `Punni: Start Loop Agent` and `Punni: Stop Loop Agent`

### UI
- [x] Implement `TaskList` webview component (mirror of checklist + current spinner + step count)
- [x] Implement recent-log tail (last ~10 tool invocations)
- [x] Implement Stop button that cleanly disarms bypass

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
