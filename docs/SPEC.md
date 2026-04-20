# Punni — VS Code Extension Specification

> **Version:** 0.1.2 (Phase 1 design — added multimodal attachment & VLM pipeline)
> **Status:** Draft
> **Last updated:** 2026-04-18

---

## Table of Contents

1. [Overview](#1-overview)
2. [Goals & Non-Goals](#2-goals--non-goals)
3. [High-Level Architecture](#3-high-level-architecture)
4. [Functional Requirements](#4-functional-requirements)
    - 4.1 [Chat Modes](#41-chat-modes)
    - 4.2 [Loop Agent Mode (Detailed)](#42-loop-agent-mode-detailed)
    - 4.3 [RAG Subsystem](#43-rag-subsystem)
    - 4.4 [Vector DB Update Strategy (Best Practice)](#44-vector-db-update-strategy-best-practice)
    - 4.5 [Fallback Retrieval (No Vector DB)](#45-fallback-retrieval-no-vector-db)
    - 4.6 [Configuration](#46-configuration)
    - 4.7 [Session Management](#47-session-management)
    - 4.8 [Multimodal Input & Attachment Pipeline](#48-multimodal-input--attachment-pipeline)
5. [Non-Functional Requirements](#5-non-functional-requirements)
6. [UI/UX Design](#6-uiux-design)
7. [Tool System](#7-tool-system)
8. [Data Flow](#8-data-flow)
9. [Security & Permission Model](#9-security--permission-model)
10. [Phase 2 Extensibility](#10-phase-2-extensibility)
11. [Tech Stack](#11-tech-stack)
12. [Project Structure](#12-project-structure)
13. [Testing Strategy](#13-testing-strategy)
14. [Milestones / Roadmap](#14-milestones--roadmap)
15. [Open Questions & Future Considerations](#15-open-questions--future-considerations)

---

## 1. Overview

**Punni** is a local-first, agentic coding AI packaged as a Visual Studio Code extension. It provides a GitHub Copilot-like chat experience backed by **Ollama** (local LLM runtime) with optional **Qdrant** (local or remote vector database) for Retrieval-Augmented Generation (RAG). Punni differentiates itself from existing offerings in three ways:

1. **Four explicit interaction modes** (Ask, Agent, Plan, Loop Agent) that make the user's intent and the agent's autonomy level unambiguous.
2. **A dedicated Loop Agent mode** that consumes a user-authored Markdown task checklist as the source of truth and iteratively executes each item to completion without per-step permission prompts.
3. **Privacy-first defaults** — no telemetry, no cloud calls, no external dependencies beyond the user-configured Ollama / Qdrant endpoints.

### Target users

- **Individual developers** who want a capable coding assistant that runs entirely on their own hardware.
- **Teams under data-residency / compliance constraints** that cannot send source to third-party APIs.
- **Power users** who value deterministic, long-running autonomous workflows (Loop Agent) for task-list-driven development.

### Core value proposition

> "Hand Punni a Markdown checklist of what needs to happen, press go, and come back when it's done — on your own machine, against your own models."

---

## 2. Goals & Non-Goals

### Phase 1 Goals (this spec)

- Ship a VS Code extension that registers a chat webview and supports Ask / Agent / Plan / Loop Agent modes.
- Integrate **Ollama** as the sole LLM provider (chat + embeddings).
- Integrate **Qdrant** as the sole vector database.
- Provide a robust **file-based fallback** when Qdrant is not configured or unreachable.
- Implement an incremental indexing pipeline with content-hash deduplication.
- Implement Loop Agent end-to-end: file picker → iterative execution → checklist writeback.
- Ship a permission system with explicit bypass gesture for Loop Agent.

### Phase 2 Goals (explicitly out of scope for implementation but reserved in architecture)

- Additional LLM providers: OpenAI-compatible endpoints, Anthropic, Google Gemini, Azure OpenAI, LM Studio, llama.cpp server.
- Additional vector stores: Chroma, Weaviate, pgvector, Pinecone, Milvus.
- Team features: shared index, collaboration, cloud sync.
- Prompt marketplace / shared skills.
- Cost-tracking dashboard for paid API providers.

### Non-Goals

- Replacing the built-in VS Code editor features (IntelliSense, formatting, linting).
- Offering a web-hosted SaaS version.
- Shipping bundled models (users must install Ollama and pull models themselves).
- Shipping telemetry of any kind in Phase 1.

---

## 3. High-Level Architecture

### 3.1 Component diagram

```
                                  ┌─────────────────────────────────────┐
                                  │          VS Code Window             │
                                  │                                     │
   ┌──────────────────┐           │  ┌──────────────────────────────┐   │
   │   User Prompt    ├──────────►│  │      Chat Webview (UI)       │   │
   └──────────────────┘           │  │  mode switcher │ message log │   │
                                  │  └────────────┬─────────────────┘   │
                                  │               │ postMessage         │
                                  │  ┌────────────▼─────────────────┐   │
                                  │  │     Extension Host (Node)    │   │
                                  │  │                              │   │
                                  │  │  ┌──────────────────────┐    │   │
                                  │  │  │   Mode Router        │    │   │
                                  │  │  │ Ask|Agent|Plan|Loop  │    │   │
                                  │  │  └─────┬────────────┬───┘    │   │
                                  │  │        │            │        │   │
                                  │  │  ┌─────▼──────┐ ┌───▼──────┐ │   │
                                  │  │  │ Agent Orch │ │ Plan Eng │ │   │
                                  │  │  └─────┬──────┘ └──────────┘ │   │
                                  │  │        │                     │   │
                                  │  │  ┌─────▼──────┐               │   │
                                  │  │  │ Tool Runtime│              │   │
                                  │  │  └─────┬──────┘               │   │
                                  │  │        │                     │   │
                                  │  │  ┌─────▼──────┐  ┌──────────┐ │   │
                                  │  │  │ RAG Pipeline├─►│ Indexer  │ │   │
                                  │  │  └─────┬──────┘  └─────┬────┘ │   │
                                  │  │        │               │      │   │
                                  │  │  ┌─────▼─────────────┐ │      │   │
                                  │  │  │ VectorStore iface │ │      │   │
                                  │  │  └───┬───────────┬───┘ │      │   │
                                  │  │      │           │     │      │   │
                                  │  │  ┌───▼──┐   ┌────▼───┐ │      │   │
                                  │  │  │Qdrant│   │InMemory│ │      │   │
                                  │  │  └───┬──┘   └────────┘ │      │   │
                                  │  │      │                 │      │   │
                                  │  │  ┌───▼──────────────┐  │      │   │
                                  │  │  │ LLMProvider iface │  │      │   │
                                  │  │  └───┬──────────────┘  │      │   │
                                  │  │      │                 │      │   │
                                  │  │  ┌───▼────┐            │      │   │
                                  │  │  │ Ollama │            │      │   │
                                  │  │  └────────┘            │      │   │
                                  │  └──────────────────────────────┘   │
                                  └────────────┬────────────────────────┘
                                               │
                              ┌────────────────┼─────────────────┐
                              │                │                 │
                         ┌────▼────┐      ┌────▼────┐      ┌─────▼─────┐
                         │ Ollama  │      │ Qdrant  │      │ Workspace │
                         │  HTTP   │      │  HTTP   │      │   files   │
                         └─────────┘      └─────────┘      └───────────┘
```

### 3.2 Component responsibilities

| Component | Responsibility |
|---|---|
| **Chat Webview** | Renders the mode switcher, message history, streaming tokens, tool-call cards, Loop Agent checklist mirror. Posts messages to the extension host. |
| **Mode Router** | Receives user prompts with an explicit `mode` tag; dispatches to the right handler (Ask, Agent, Plan, Loop Agent). |
| **Agent Orchestrator** | Runs a tool-calling loop: LLM → tool dispatch → tool result → LLM → ... until the LLM emits a terminal response. |
| **Plan Engine** | Specialized prompt + structured output parser that produces a numbered plan without invoking tools. |
| **Tool Runtime** | Registers tools, validates arguments against JSON Schema, checks permissions, executes, returns structured results. |
| **RAG Pipeline** | On query: embed, retrieve, rerank, format context. On file change: chunk, embed, upsert. |
| **Indexer** | File watcher, hashing, batched embedding, workspace-scoped collection management. |
| **VectorStore interface** | Abstract `upsert / search / delete / createCollection / healthCheck`. Implementations: `QdrantStore`, `InMemoryStore`. |
| **LLMProvider interface** | Abstract `chat(stream) / embed / listModels / healthCheck`. Implementation in Phase 1: `OllamaProvider`. |

---

## 4. Functional Requirements

### 4.1 Chat Modes

Users explicitly choose a mode before sending a prompt. The mode determines which capabilities are unlocked for the turn.

| Mode | Tool use | Writes files | Runs commands | RAG | Typical use |
|---|---|---|---|---|---|
| **Ask** | ❌ | ❌ | ❌ | ✅ | "Explain this function", "How does X work?" |
| **Agent** | ✅ (per-action prompt) | ✅ with approval | ✅ with approval | ✅ | "Refactor this module to use async/await" |
| **Plan** | ❌ (read-only reasoning) | ❌ | ❌ | ✅ | "Design an approach to add OAuth login" |
| **Loop Agent** | ✅ (bypass permitted) | ✅ | ✅ | ✅ | "Work through `tasks/sprint-42.md` until done" |

#### 4.1.1 Ask mode

- LLM receives the user prompt plus retrieved context from the RAG pipeline.
- No tool calls are permitted — if the LLM attempts a tool call, the orchestrator responds with a synthetic "tools disabled" message and asks the LLM to answer from context only.
- Response is streamed token-by-token to the webview.
- Max context tokens: respects `punni.rag.maxContextTokens` (default 8000).

#### 4.1.2 Agent mode

- Full tool access (see [§7 Tool System](#7-tool-system)).
- Each tool call surfaces an inline permission card in the webview: **Allow once / Allow for session / Deny / Always allow this tool**.
- Tool-permission session-scoped allowances expire when the webview is closed or the workspace folder changes. (This "session" refers to tool permissions only — see §4.7 for chat session management.)
- Tool output is rendered as a collapsible card with the tool name, arguments (truncated), and result preview.
- Agent loop has a configurable iteration cap (`punni.agent.maxIterations`, default 25) to prevent runaway.

#### 4.1.3 Plan mode

- Uses a dedicated system prompt that instructs the LLM to produce a numbered, structured implementation plan.
- Enforced via structured output: the LLM must emit JSON matching a `Plan` schema (`{ title, context, steps: [{ id, description, files_touched, verification }], risks, open_questions }`).
- No tool execution; however, the RAG pipeline **is** invoked to gather context for better-informed planning.
- The webview renders the plan as a pretty checklist the user can copy, save as a Markdown file, or hand to Loop Agent as input.

#### 4.1.4 Loop Agent mode

See [§4.2](#42-loop-agent-mode-detailed).

---

### 4.2 Loop Agent Mode (Detailed)

Loop Agent is Punni's headline feature. It takes a Markdown task checklist and drives it to completion autonomously, updating the checklist as it goes.

#### 4.2.1 Activation flow

1. User switches the mode selector to **Loop Agent**.
2. A file picker appears (filtered to `**/*.md`) for the user to choose the task file. Default starting directory: workspace root; remembers last choice per workspace.
3. A **blocking modal confirmation** shows:
    - The path of the selected task file.
    - The number of unchecked tasks detected.
    - A bold warning that permission prompts will be bypassed for the duration of the run.
    - Toggleable options: `maxIterations`, `allowedCommandsOverride`.
    - Primary button: **Start Loop Agent** (requires explicit click).
    - Secondary: **Cancel**.
4. On confirmation, Loop Agent begins.

#### 4.2.2 Task file format

Loop Agent parses **GitHub-flavored Markdown task lists** using `markdown-it` + a task-list plugin. Recognized patterns:

```markdown
- [ ] Unchecked task  <!-- will be worked on -->
- [x] Checked task    <!-- already complete, skipped -->
- [~] Skipped task    <!-- user-marked skip, treated as complete -->
* [ ] Alternate bullet style also supported
1. [ ] Numbered tasks also supported
```

Rules:

- Tasks may be nested; Loop Agent processes in **document order** (depth-first pre-order traversal).
- A parent task is considered complete only when all its children are complete.
- Sub-bullet lines under a task (non-checkbox bullets) are treated as **additional context / acceptance criteria** for that task.
- Headings (`##`, `###`) preceding a task provide grouping context ("section") that is included in the prompt.

#### 4.2.3 Iteration loop

```
parse_tasks(file)
for task in next_unchecked_tasks():
    ctx = rag.retrieve(task.description + task.acceptance_criteria)
    plan = llm.plan(task, ctx)           # short inline plan
    while not task_done and iterations < cap:
        step = agent.next_step(plan, tool_results)
        if step.is_terminal: break
        tool_result = tool_runtime.run(step.tool_call, bypass=True)
        log(step, tool_result)
        iterations += 1
    verification = llm.verify(task, tool_results)
    if verification.passed:
        mark_task_complete(file, task)   # atomic file write
        append_progress_log(task, verification.summary)
    else:
        on_failure_policy(task, verification.reason)
```

#### 4.2.4 Writing back progress

- When a task is verified complete, Loop Agent replaces `- [ ]` with `- [x]` on the exact line of that task.
- Writes are **atomic**: read full file → apply single-line replacement → write to temp file → rename over original.
- A timestamp comment is appended to the end of the file block for that task:
    ```markdown
    - [x] Implement login endpoint  <!-- punni: done 2026-04-15T10:33:12Z -->
    ```
- Optionally (configurable), a sibling progress log file `<task-file>.progress.md` is appended with per-task summaries, diffs touched, and commands run.

#### 4.2.5 Permission bypass semantics

- When Loop Agent is armed via the confirmation modal, it sets a **session-scoped** flag `loopAgent.bypassArmed = true`.
- While armed, the Tool Runtime **does not surface permission prompts** for tools whose category is in the `loopAgent.allowedCategories` allowlist.
- Tools **outside** the allowlist (e.g., `run_terminal_command` with a command matching a denylist pattern, or `write_file` to paths outside the workspace) still surface a modal and pause the loop.
- The bypass flag is cleared when:
    - The loop finishes normally.
    - The user clicks the persistent **Stop Loop Agent** button in the UI.
    - The extension deactivates, the window reloads, or the workspace folder changes.
- The bypass flag is **never persisted to disk**. Every new session requires a fresh arm.

#### 4.2.6 Safety guardrails

| Guardrail | Behavior |
|---|---|
| **Workspace sandbox** | All file paths must resolve inside `vscode.workspace.workspaceFolders[0].uri.fsPath`. Paths outside are rejected and surface a modal. |
| **Command allowlist** | `run_terminal_command` checks the command's first token against `punni.loopAgent.allowedCommands` (default: `npm`, `pnpm`, `yarn`, `node`, `tsc`, `eslint`, `prettier`, `git status`, `git diff`, `pytest`, `python`, etc.). |
| **Command denylist** | Hard deny: `rm -rf /`, `sudo *`, `curl * | sh`, `git push --force*`, `git reset --hard*`, `:(){...}`, etc. These **never** bypass, even when armed. |
| **Destructive git ops** | `git push`, `git reset --hard`, `git clean -fd`, `git checkout --` always require explicit confirmation regardless of bypass. |
| **Network egress** | By default no tool calls external URLs beyond the configured Ollama and Qdrant endpoints. A future tool `http_fetch` is gated behind a separate setting. |
| **Iteration cap** | `punni.loopAgent.maxIterations` (default 200) across all tasks; `punni.loopAgent.maxIterationsPerTask` (default 30) per single task. Exceeding pauses the loop and asks the user. |
| **Consecutive failures** | ≥ 3 consecutive task-verification failures pauses the loop. |

#### 4.2.7 Stopping conditions

The loop stops when **any** of the following become true:

- All tasks in the file are complete (`- [x]` or `- [~]`).
- The user clicks **Stop Loop Agent**.
- The global iteration cap is reached.
- A hard error occurs (Ollama unreachable, Qdrant down and fallback also errors, unrecoverable tool failure).
- Consecutive failure threshold is breached.
- The task file is modified externally mid-run (detected by mtime + hash); the loop pauses and prompts the user to reload.

#### 4.2.8 Failure handling per task

- **Verification failed** → retry same task once with the failure reason included in the next prompt. If still failing, mark with `- [!]` (attention) and move on **only if** `punni.loopAgent.continueOnFailure = true` (default `false` — stop by default).
- **Tool call rejected by guardrail** → surface modal, pause loop, wait for user decision.
- **LLM / network error** → exponential backoff (250 ms, 500 ms, 1 s, 2 s, up to 30 s), then pause and surface error to user.

---

### 4.3 RAG Subsystem

The RAG subsystem provides relevant context for every LLM call in every mode.

#### 4.3.1 Indexing pipeline

```
file event ──► ignore filter ──► chunker ──► hasher ──► embedder ──► vector store
```

1. **File event source** — `vscode.workspace.createFileSystemWatcher('**/*')` for creates/updates/deletes + initial workspace scan on activation.
2. **Ignore filter** — respects `.gitignore`, `.punniignore`, and a hard-coded list (`node_modules/`, `.git/`, `out/`, `dist/`, `build/`, `coverage/`, `*.lock`, binary extensions).
3. **Chunker** — see below.
4. **Hasher** — SHA-256 of chunk content; used as chunk ID suffix to enable idempotent upserts.
5. **Embedder** — batched calls to Ollama `/api/embeddings` (default model: `nomic-embed-text`). Batch size: 16 chunks. Retries with exponential backoff.
6. **Vector store** — upsert with `{ id, vector, payload }` where payload carries `{ filePath, startLine, endLine, language, chunkHash, updatedAt, size }`.

#### 4.3.2 Chunking strategy

- **Code files** (languages with a tree-sitter grammar available in `web-tree-sitter`): **AST-aware chunking** — chunks align to function / method / class boundaries, with a max size cap (default 1500 characters) and overflow splitting.
- **Markdown files**: split on heading boundaries (`##`+), preserving parent-heading context as a prefix.
- **Plain text / unknown**: sliding window of 1200 chars with 150-char overlap.
- **Very small files** (< 200 chars): stored as a single chunk.
- **Very large files** (> 500 KB or binary detected via null bytes): skipped with a log entry.

Each chunk carries metadata that survives into retrieval: `filePath`, `language`, `symbolName` (if AST-aware), `headingPath` (Markdown), line range.

#### 4.3.3 Retrieval

1. **Embed** the user query (same embedding model as indexing).
2. **Vector search** — top-K (default K=12) nearest neighbors by cosine similarity.
3. **MMR diversification** — re-rank top-K with Maximal Marginal Relevance (λ=0.5) to produce the final top-N (default N=6) with higher diversity.
4. **Lightweight lexical overlay** — also run a ripgrep search for rare tokens in the query; merge results with a configurable weight.
5. **Context assembly** — concatenate chunks with clear delimiters:
    ```
    === file: src/auth/login.ts (lines 12-47) ===
    <chunk content>
    === end ===
    ```
6. **Token budget** — trim to `punni.rag.maxContextTokens` using tiktoken-style estimation (approx 4 chars/token), preferring higher-ranked chunks.

#### 4.3.4 Reranking (optional)

Reserved hook: `Reranker.rerank(query, chunks)`. Phase 1 ships a no-op reranker. Phase 2 may add a small local cross-encoder (e.g., `cross-encoder/ms-marco-MiniLM-L-6-v2` via a companion Ollama or local Python sidecar — TBD).

---

### 4.4 Vector DB Update Strategy (Best Practice)

This section specifies how Punni keeps the Qdrant collection consistent with the workspace, minimizing Ollama embedding calls.

#### 4.4.1 Collection model

- **One collection per workspace**, named `punni-<hash>` where `<hash>` = first 12 hex chars of SHA-256 of the absolute workspace root path.
- Collection is created lazily on first indexing run; vector size is read from a probe call to Ollama (`dim = len(embed("probe"))`).
- Distance metric: **Cosine**.
- Payload index on `filePath` (keyword) for fast per-file deletes.

#### 4.4.2 Chunk identity

- Stable chunk ID = `sha256(absolutePath + ':' + startLine + '-' + endLine + ':' + chunkHash)` truncated to 64 bits as a UUID v5-style string.
- Chunk payload includes `chunkHash` so we can tell whether a re-indexed chunk actually changed.

#### 4.4.3 Update strategy

On **file create / modify**:

1. Compute new chunks + hashes.
2. Query existing chunks for this `filePath` from Qdrant.
3. Diff:
    - Chunks with matching ID present and same `chunkHash` → **skip** (no embedding call).
    - Chunks with matching ID but different `chunkHash` → **re-embed and upsert**.
    - Existing chunks whose ID is not in the new set → **delete**.
    - New chunks not in the existing set → **embed and upsert**.
4. Batch embedding calls (size 16) and batch upserts (size 64).

On **file delete**:

1. `delete(filter: { filePath == deletedPath })`.

On **file rename**:

1. Treat as delete + create (the chunk IDs change because path changes).

#### 4.4.4 Debouncing and backpressure

- File events coalesce in a 500 ms window per file; only the final state triggers an indexing run.
- A global concurrency limit (default 4) caps parallel file indexing jobs.
- If Ollama becomes unreachable, indexing pauses with exponential backoff; queued events persist in memory up to a cap of 10 000 events, after which oldest are dropped and a "full reindex required" flag is set.

#### 4.4.5 Full reindex triggers

- User command: `Punni: Rebuild Index`.
- First activation in a workspace with no existing collection.
- Embedding model change detected (`dim` mismatch against existing collection → prompt user to reindex; require confirmation because it deletes the old collection).
- Extension version bump with schema migration flag.

#### 4.4.6 Health and observability

- Status bar item shows indexing state: **Indexing (42 / 1310) …** / **Indexed** / **Error** / **Paused**.
- Output channel `Punni: Indexing` logs each batch with file path, chunk count, and duration.
- `Punni: Show Index Stats` command opens a webview panel with per-workspace counters.

---

### 4.5 Fallback Retrieval (No Vector DB)

When `punni.qdrant.url` is empty, unreachable, or explicitly disabled, Punni falls back to a fully in-process retrieval strategy that is **best-practice for the no-vector-DB case**.

#### 4.5.1 Hybrid retrieval

The fallback combines three signals:

1. **In-memory dense similarity** — chunks are embedded via Ollama (same as normal) and stored in a process-local `Float32Array` matrix. Cosine similarity computed with a SIMD-friendly dot-product loop. Capped at `punni.rag.fallback.maxChunks` (default 20 000 chunks) with LRU eviction keyed on `lastAccessedAt`.
2. **BM25 lexical** — a lightweight in-memory BM25 index (k1=1.5, b=0.75) built over the same chunks. Excellent for rare identifiers (function names, error messages) that embeddings miss.
3. **Ripgrep code search** — for queries containing literal tokens, a shell-out to `rg --json --max-count 5` fetches raw file hits. Used as a third signal and as ground truth when the LLM asks for `search_codebase`.

Final ranking = normalized weighted sum:

```
score = 0.55 * cosine + 0.35 * bm25 + 0.10 * rg_presence
```

Weights are tunable via `punni.rag.fallback.weights`.

#### 4.5.2 Persistence

- The in-memory indexes are **persisted to disk** at `${globalStorageUri}/fallback/<workspace-hash>/` as:
    - `embeddings.bin` — raw Float32Array on disk, memory-mapped on load.
    - `manifest.json` — chunk metadata array (id, filePath, range, hash).
    - `bm25.json` — term frequency + document frequency tables.
- Persistence writes are append-only with periodic compaction (every 500 mutations) to keep startup fast.
- On extension activation, the fallback index loads in the background; queries wait up to 2 s for readiness before degrading to ripgrep-only.

#### 4.5.3 Memory budget

- Estimated footprint for 20 000 chunks @ 768-dim float32 ≈ 60 MB; with BM25 tables, ≈ 80 MB total.
- `punni.rag.fallback.maxChunks` guards the cap. When exceeded, the LRU policy evicts the least-recently-retrieved chunks (not files) to preserve recently-useful context.

#### 4.5.4 Consistency

- Fallback updates follow the same file-watcher events as Qdrant updates (§4.4.3) — delete-then-insert semantics, chunk-hash deduplication.
- On reconnect to Qdrant, the fallback index is retained as a warm cache for one session and purged on next activation if Qdrant remains healthy.

---

### 4.6 Configuration

All settings live under the `punni.*` namespace in VS Code's settings.

```jsonc
{
  // ─── LLM / Ollama ────────────────────────────────────────
  "punni.ollama.url":            "http://localhost:11434",
  "punni.ollama.chatModel":      "llama3.1:8b-instruct-q4_K_M",
  "punni.ollama.embeddingModel": "nomic-embed-text",
  "punni.ollama.requestTimeoutMs": 120000,
  "punni.ollama.keepAliveSec":   600,

  // ─── Vector store / Qdrant ───────────────────────────────
  "punni.qdrant.url":            "",              // empty → fallback mode
  "punni.qdrant.apiKey":         "",
  "punni.qdrant.collectionPrefix": "punni",
  "punni.qdrant.distance":       "Cosine",

  // ─── RAG ─────────────────────────────────────────────────
  "punni.rag.chunkSize":         1500,
  "punni.rag.chunkOverlap":      150,
  "punni.rag.topK":              12,
  "punni.rag.topN":              6,
  "punni.rag.mmrLambda":         0.5,
  "punni.rag.maxContextTokens":  8000,

  // ─── Fallback retrieval ─────────────────────────────────
  "punni.rag.fallback.maxChunks": 20000,
  "punni.rag.fallback.weights": {
      "cosine": 0.55, "bm25": 0.35, "rg": 0.10
  },

  // ─── Indexer ─────────────────────────────────────────────
  "punni.indexer.debounceMs":    500,
  "punni.indexer.maxConcurrency": 4,
  "punni.indexer.extraIgnore":   [],

  // ─── Agent ───────────────────────────────────────────────
  "punni.agent.maxIterations":   25,
  "punni.agent.defaultPermission": "ask",     // ask | allow | deny

  // ─── Loop Agent ──────────────────────────────────────────
  "punni.loopAgent.maxIterations":         200,
  "punni.loopAgent.maxIterationsPerTask":  30,
  "punni.loopAgent.allowedCommands": [
      "npm", "pnpm", "yarn", "node", "tsc",
      "eslint", "prettier", "pytest", "python",
      "git status", "git diff", "git log"
  ],
  "punni.loopAgent.deniedCommands":  ["rm -rf /", "sudo", "git push", "git reset --hard"],
  "punni.loopAgent.continueOnFailure": false,
  "punni.loopAgent.writeProgressLog":  true,

  // ─── Vision-Language Model (VLM) ────────────────────────
  "punni.vlm.model":             "",          // e.g. "llava:13b", "moondream", "bakllava"
                                              // empty → use punni.ollama.chatModel (if it supports vision)
  "punni.vlm.maxImages":         5,           // hard cap on images per message; enforced in UI

  // ─── UI / UX ─────────────────────────────────────────────
  "punni.ui.streaming":          true,
  "punni.ui.codeTheme":          "auto",

  // ─── Telemetry ───────────────────────────────────────────
  "punni.telemetry.enabled":     false        // reserved; not sent in Phase 1
}
```

A corresponding `package.json` `contributes.configuration` block exposes these with descriptions, enums, and defaults.

---

### 4.7 Session Management

Punni supports **multiple named chat sessions per workspace**. Each session has its own conversation history, mode selection, and name, and sessions persist across VS Code restarts.

#### 4.7.1 Session data model

```ts
interface SessionData {
    id:        string;      // UUID v4, assigned at creation
    name:      string;      // User-editable label, default "Session N"
    createdAt: number;      // Unix timestamp ms
    mode:      PunniMode;   // Last-used mode for this session
    messages:  SessionMessage[];
}

interface SessionMessage {
    role:      'user' | 'assistant' | 'error';
    content:   string;
    timestamp: number;      // Unix timestamp ms
}
```

#### 4.7.2 Session lifecycle

| Action | Behaviour |
|---|---|
| **New session** | Creates a `SessionData` with a fresh UUID, default name "Session N", mode `ask`, and an empty message array. Immediately becomes the active session. |
| **Switch session** | Sets `_activeId` to the chosen session; the webview receives a `loadSession` message and replays the full message history. |
| **Delete session** | Removes the session; if it was active, the most-recently-created remaining session becomes active. If no sessions remain after deletion, a fresh session is auto-created to ensure at least one always exists. |
| **Rename session** | Updates `SessionData.name` in place. |
| **Mode change** | Stored per-session via `setMode()`; restored when switching back to that session. |

#### 4.7.3 Persistence

- Sessions are persisted to `vscode.Memento` (`workspaceState`) under the key `punni.sessions.v1` as `{ sessions: SessionData[], activeId: string }`.
- Writes are synchronous to the Memento on every mutation (create, switch, delete, rename, append message, set mode).
- On activation, the last-active session is restored; if no stored data exists, one session is auto-created.

#### 4.7.4 Single webview panel constraint

There is **one chat webview panel** per VS Code window. Calling `Punni: Open Chat` when the panel already exists reveals the existing panel rather than opening a second one. Multiple sessions are exposed through the Sessions tab in the sidebar, not through separate panels.

#### 4.7.5 Current limitation — LLM conversation history

Session messages are **stored and replayed in the UI** but are **not currently forwarded to the LLM**. Each LLM call is sent as a single-turn request (system prompt + current user query + RAG context). Multi-turn conversation context is reserved as a Phase 2 enhancement (see §15, item 11).

---

### 4.8 Multimodal Input & Attachment Pipeline

Punni supports attaching image files and PDF documents to a chat message. Attached content is pre-processed before the final prompt is sent to the chat model.

#### 4.8.1 Supported attachment types

| Type | Extensions | Processing path |
|---|---|---|
| **Raster image** | `.png` `.jpg` `.jpeg` `.gif` `.webp` | VLM context extraction → chat model |
| **PDF** | `.pdf` | VLM context extraction (per-page rendering) → chat model |
| **Text / code / Markdown** | `.txt` `.md` `.ts` `.py` `.js` etc. | Inline into prompt directly → chat model |

Maximum images per message: `punni.vlm.maxImages` (default 5). PDFs count as one attachment each; their page count does not affect the image cap.

#### 4.8.2 VLM context extraction (images & PDFs)

When one or more image or PDF attachments are present:

1. **Intent analysis** — Punni sends the user's text prompt to the chat model (without attachments) with a lightweight meta-prompt asking: *"What visual or document context is needed from the attached file(s) to answer this request?"* The response is a short natural-language query (the **VLM query**).
2. **VLM call** — the VLM query plus each attachment (as base-64 encoded data URL) is sent to the model specified in `punni.vlm.model` via Ollama's multimodal `/api/chat` endpoint. If `punni.vlm.model` is empty, the chat model (`punni.ollama.chatModel`) is used directly (it must support vision).
3. **Context assembly** — the VLM returns a textual description / analysis of each attachment. These are concatenated with clear delimiters:
    ```
    === attachment: diagram.png (VLM analysis) ===
    The diagram shows a three-tier architecture with …
    === end ===
    ```
4. **Final LLM call** — the assembled VLM context is prepended to the RAG context and the combined payload is sent to the chat model along with the original user prompt to produce the final answer.

#### 4.8.3 Text file attachments

When an attachment is a text-based file (no visual content):

1. The file contents are read from disk.
2. The contents are inlined directly into the prompt payload under a delimiter:
    ```
    === attachment: notes.md ===
    <file contents>
    === end ===
    ```
3. No VLM call is made. The text is treated identically to RAG context and subject to the same `punni.rag.maxContextTokens` budget.

#### 4.8.4 PDF rendering

- Phase 1: PDFs are rendered page-by-page to PNG using the `pdfjs-dist` library (bundled, no native dep) and each page image is passed to the VLM individually (up to a configurable max pages cap, default 10 pages).
- Page images beyond the cap trigger a user-visible warning: *"PDF has N pages; only the first 10 were analysed."*

#### 4.8.5 Data flow with attachments

```
User prompt + attachments
        │
        ▼
 AttachmentResolver
  ├── image/PDF? ──► VLM intent query ──► VLM call ──► VLM context text
  └── text file? ──► read file ──────────────────────► inline text
        │
        ▼
 ContextBuilder (RAG context + VLM context + inline text)
        │
        ▼
 Chat model → final answer → Webview
```

#### 4.8.6 Configuration

See §4.6 for `punni.vlm.model` and `punni.vlm.maxImages`. Additional settings:

```jsonc
"punni.vlm.pdfMaxPages": 10   // max pages to render and analyse per PDF attachment
```

#### 4.8.7 UI affordances

- See §6.2 for paste-to-attach, "+" button, and attachment strip.
- If `punni.vlm.model` is not set and the active chat model does not appear to support vision, a warning icon appears on the attachment strip with a tooltip: *"No VLM configured — image/PDF analysis may fail. Set punni.vlm.model in settings."*

---

## 5. Non-Functional Requirements

### 5.1 Performance

| Metric | Target |
|---|---|
| First-token latency (Ask, Ollama local, 8 B model) | < 1.5 s on warm model, < 10 s cold |
| Index throughput | ≥ 50 chunks/s on 8-core CPU with `nomic-embed-text` |
| Fallback query latency | < 200 ms for 20 k chunks |
| Qdrant query latency | < 50 ms p95 for top-K on 100 k chunks |
| Extension activation | < 250 ms (lazy load heavy deps) |

### 5.2 Privacy

- No analytics, no crash reporting, no network calls to domains other than the user-configured Ollama / Qdrant endpoints.
- `punni.telemetry.enabled` is reserved for future opt-in telemetry — Phase 1 ships with all telemetry paths as no-ops.
- The user's source code never leaves the machine unless they point Ollama or Qdrant at a remote endpoint.

### 5.3 Reliability

- All external calls wrapped in retry-with-exponential-backoff (initial 250 ms, max 30 s, max 5 retries).
- Fatal errors surface in a toast **and** in the `Punni` output channel with a full stack.
- The Loop Agent persists minimal state (current task index + iteration count) to `globalStorageUri` every completed task, enabling crash-resume on next activation.

### 5.4 Observability

- Output channels: `Punni` (general), `Punni: Indexing`, `Punni: Agent`, `Punni: Loop Agent`.
- Log level setting: `punni.logLevel` = `error | warn | info | debug` (default `info`).
- Status bar: indexing progress + current mode indicator.

### 5.5 Accessibility

- Webview UI meets WCAG 2.1 AA for color contrast.
- All controls have keyboard shortcuts; focus order matches visual order.
- Screen-reader labels on mode switcher, tool cards, and task list.

---

## 6. UI/UX Design

### 6.1 Extension surfaces

- **Activity Bar icon** — custom Punni logo opens the primary sidebar view.
- **Primary sidebar: "Punni Chat"** — the main chat webview.
- **Primary sidebar: "Punni Sessions"** — lists all sessions for the current workspace (sorted newest-first); supports New, Switch, Delete, Rename actions (see §4.7).
- **Secondary panel: "Punni: Tasks"** — visible only while Loop Agent is active; shows the checklist mirror.
- **Status bar** — indexing progress + mode indicator.
- **Command Palette** — all major actions: `Punni: Open Chat`, `Punni: Rebuild Index`, `Punni: Start Loop Agent`, `Punni: Stop Loop Agent`, `Punni: Show Index Stats`.

### 6.2 Chat webview layout

```
┌──────────────────────────────────────────┐
│ Punni                         ⚙  ↻  ⋯    │  ← header (settings, rebuild index, menu)
├──────────────────────────────────────────┤
│ [ Ask ▼ ]   [Context: 12 chunks]   🟢    │  ← mode switcher, context info, status
├──────────────────────────────────────────┤
│                                          │
│   user: How does authentication work?    │
│                                          │
│   assistant: <streaming tokens…>         │
│   ▸ src/auth/login.ts (lines 12-47)      │  ← RAG source citations
│   ▸ src/auth/session.ts (lines 1-30)     │
│                                          │
│   ┌────────────────────────────────────┐ │
│   │ 🔧 Tool call: read_file             │ │  ← tool card (agent mode)
│   │ path: src/auth/token.ts            │ │
│   │ [Allow] [Allow session] [Deny]     │ │
│   └────────────────────────────────────┘ │
│                                          │
├──────────────────────────────────────────┤
│ ┌──────────────────────────────────────┐ │
│ │ [img1.png ✕] [diagram.pdf ✕]         │ │  ← attachment preview strip (visible when
│ └──────────────────────────────────────┘ │     attachments are present)
│ [+]  Type a message…              [⇧↵]  │  ← [+] opens file picker; paste image direct
└──────────────────────────────────────────┘
```

**Attachment UI rules:**

- **Paste to attach** — pasting an image from the clipboard (PNG/JPG/GIF/WEBP) adds it to the attachment strip. Limit: `punni.vlm.maxImages` (default 5) images per message; once reached, paste is silently ignored and the strip shows a badge `5/5`.
- **"+" button** — opens VS Code's native file picker filtered to `*.png,*.jpg,*.jpeg,*.gif,*.webp,*.pdf,*.txt,*.md` and common text extensions. Multiple files can be selected.
- **Attachment strip** — each attachment renders as a pill with a thumbnail (images) or file icon (PDF / text) and a `✕` dismiss button.
- **Sending** — when the user submits, attachments are resolved through the pipeline described in §4.8 before the message reaches the LLM.

### 6.3 Loop Agent progress view

```
┌─── Punni: Tasks ───────────────────────┐
│ File: tasks/sprint-42.md               │
│ Progress: 3 / 8 tasks  ⏱ 00:14:27       │
│ [■ Stop Loop Agent]                    │
├────────────────────────────────────────┤
│ ✅ Add login endpoint                  │
│ ✅ Add signup endpoint                 │
│ ✅ Add rate limiting middleware        │
│ 🔄 Add refresh-token support   ← current│
│    ▸ Step 4/7: writing tests           │
│ ⬜ Add logout endpoint                 │
│ ⬜ Update OpenAPI schema               │
│ ⬜ Add integration tests               │
│ ⬜ Update README                       │
├────────────────────────────────────────┤
│ Recent log:                            │
│   10:33 edit_file src/auth/refresh.ts  │
│   10:33 run_terminal_command npm test  │
│   10:34 ✓ tests passed                 │
└────────────────────────────────────────┘
```

### 6.4 Interaction principles

- **Mode is always visible** — the switcher is pinned to the top of the chat.
- **Every tool call is auditable** — the tool card persists in the transcript even after approval.
- **Loop Agent is impossible to start by accident** — two-click arm (switch mode → confirm modal).
- **Citations are clickable** — clicking `src/auth/login.ts (lines 12-47)` opens the editor to that range.
- **Streaming is default** — partial responses render as they arrive; the user sees progress immediately.

---

## 7. Tool System

Tools are the primitives the LLM can invoke in Agent and Loop Agent modes. Each tool has a JSON Schema for its parameters, a permission category, and a deterministic executor.

### 7.1 Tool registry

| Name | Category | Purpose |
|---|---|---|
| `read_file` | `fs.read` | Read full or partial contents of a workspace file. |
| `write_file` | `fs.write` | Create or overwrite a file (must be in workspace). |
| `edit_file` | `fs.write` | Search-and-replace edit; safer than `write_file` for existing files. |
| `list_directory` | `fs.read` | List entries of a workspace directory. |
| `search_codebase` | `fs.read` | Ripgrep-style search across the workspace. |
| `run_terminal_command` | `exec` | Execute a shell command in an integrated terminal with captured output. |
| `rag_query` | `rag` | Return top-N RAG chunks for an arbitrary query (useful for self-directed exploration). |

### 7.2 Schemas (abridged)

```jsonc
{
  "name": "read_file",
  "parameters": {
    "type": "object",
    "properties": {
      "path":      { "type": "string", "description": "Workspace-relative path" },
      "startLine": { "type": "integer", "minimum": 1, "default": 1 },
      "endLine":   { "type": "integer", "minimum": 1 }
    },
    "required": ["path"]
  }
}
```

```jsonc
{
  "name": "edit_file",
  "parameters": {
    "type": "object",
    "properties": {
      "path":      { "type": "string" },
      "oldString": { "type": "string", "description": "Exact existing content to replace" },
      "newString": { "type": "string" },
      "replaceAll": { "type": "boolean", "default": false }
    },
    "required": ["path", "oldString", "newString"]
  }
}
```

```jsonc
{
  "name": "run_terminal_command",
  "parameters": {
    "type": "object",
    "properties": {
      "command": { "type": "string" },
      "cwd":     { "type": "string", "description": "Workspace-relative cwd; defaults to workspace root" },
      "timeoutMs": { "type": "integer", "default": 120000 }
    },
    "required": ["command"]
  }
}
```

Full schemas live in `src/tools/schemas/*.json` and are loaded at activation.

### 7.3 Permission categories

| Category | Default (Agent mode) | Default (Loop Agent armed) |
|---|---|---|
| `fs.read`  | allow (after first prompt) | allow |
| `fs.write` | ask | allow (in workspace only) |
| `exec`     | ask | allow (allowlist) / deny (denylist) |
| `rag`      | allow | allow |

---

## 8. Data Flow

### 8.1 Ask / Agent / Plan turn

```
 User ─► Webview ─► Extension Host ─► Mode Router
                                          │
                                          ▼
                                   RAG.retrieve(query)
                                          │
                                          ▼
                                   LLM.chat(system, context, history)
                                          │
           ┌──────────────────────────────┤  (Agent only)
           ▼                              │
    tool_call emitted                     │
           │                              │
    Tool Runtime                          │
    ├─ permission check                   │
    └─ execute                            │
           │                              │
    tool_result ─────────────────────────►│
                                          ▼
                                   LLM.chat(…, tool_result)
                                          │
                                   terminal response
                                          │
                                          ▼
                                   Webview render
```

### 8.2 Loop Agent turn

```
 User picks file
   │
   ▼
 parse_tasks ──► select_next_unchecked
                       │
                       ▼
                 RAG.retrieve(task context)
                       │
                       ▼
                 inline_plan (LLM)
                       │
           ┌───────────┴───────────┐
           ▼                       │
      agent_step (LLM + tool)      │
           │                       │
      tool_runtime(bypass=true)    │
           │                       │
      log + iterate ───────────────┘
           │
           ▼
      verify (LLM evaluates)
           │
    pass ──┤
           ▼
      write_back "- [x]"
           │
           ▼
      next_task (loop)
```

### 8.3 Indexer

```
 fs watcher ─► debounce ─► ignore filter ─► chunker ─► hasher
                                                          │
                                                          ▼
                                              diff vs existing payloads
                                                          │
                                 ┌────────────┬───────────┴─────┬──────────────┐
                                 ▼            ▼                 ▼              ▼
                              delete       unchanged         re-embed        new embed
                                 │           (skip)              │              │
                                 └──────────────────────┬────────┴──────────────┘
                                                        ▼
                                                  vector store upsert
```

---

## 9. Security & Permission Model

### 9.1 Permission states

| State | Scope | Storage |
|---|---|---|
| **Allow once** | current tool call only | in-memory |
| **Allow for session** | until webview close or workspace change (tool-permission scope; independent of chat session — see §4.7) | in-memory |
| **Always allow (this tool)** | persistent across restarts | `workspaceState` |
| **Deny** | current tool call only | in-memory |
| **Always deny** | persistent across restarts | `workspaceState` |

### 9.2 Loop Agent bypass

- Bypass requires an explicit arming gesture (confirmation modal) and is **session-only**.
- Bypass does **not** override the hard denylist (`punni.loopAgent.deniedCommands`).
- Bypass does **not** override the workspace sandbox (paths outside workspace root are rejected).
- A persistent notification badge on the status bar shows "Loop Agent armed" while active.

### 9.3 Command allowlist / denylist semantics

- Allowlist match: the command's first whitespace-separated token (or the full "git subcommand" pair for git) matches an entry.
- Denylist match: any substring of the full command string matches a denylist pattern (simple contains).
- Denylist wins ties.

### 9.4 Workspace sandbox

- All `path` parameters to `read_file`, `write_file`, `edit_file`, `list_directory`, `run_terminal_command.cwd` are resolved to absolute paths and checked: must be equal to, or a descendant of, `workspaceFolders[0].uri.fsPath`.
- Symlinks are resolved before the check (to prevent symlink escape).

### 9.5 Secret handling

- Qdrant API key stored via `vscode.SecretStorage`, not plain settings.
- Never logged to output channels (redacted to `***`).
- Reserved: when Phase 2 adds cloud providers, their API keys use the same path.

### 9.6 Audit log

- Every tool invocation (parameters + result size + duration + permission decision) is logged to `Punni: Audit` output channel.
- Log lines are one JSON object per line for machine parsing.
- Retention: last 10 000 lines (in-memory) + rotated file at `${globalStorageUri}/audit/audit-YYYYMMDD.log`.

---

## 10. Phase 2 Extensibility

Architectural seams exist from day one so Phase 2 is *additive* — new adapters, not core rewrites.

### 10.1 LLMProvider interface

```ts
export interface LLMProvider {
    readonly id: string;                          // "ollama", "openai", "anthropic", …
    healthCheck(): Promise<HealthStatus>;
    listChatModels(): Promise<ModelInfo[]>;
    listEmbeddingModels(): Promise<ModelInfo[]>;
    chat(req: ChatRequest): AsyncIterable<ChatDelta>;
    embed(req: EmbedRequest): Promise<number[][]>;
}
```

Phase 2 candidates:

- `OpenAICompatibleProvider` — covers OpenAI, LM Studio, llama.cpp server, vLLM, any `/v1/chat/completions` endpoint.
- `AnthropicProvider` — Claude via Messages API.
- `GoogleProvider` — Gemini via Generative Language API.
- `AzureOpenAIProvider` — Azure deployment endpoints.

### 10.2 VectorStore interface

```ts
export interface VectorStore {
    readonly id: string;                          // "qdrant", "chroma", "pgvector", …
    ensureCollection(opts: CollectionOpts): Promise<void>;
    upsert(points: Point[]): Promise<void>;
    search(vec: number[], topK: number, filter?: Filter): Promise<ScoredPoint[]>;
    delete(filter: Filter): Promise<void>;
    healthCheck(): Promise<HealthStatus>;
}
```

Phase 2 candidates: **Chroma**, **Weaviate**, **pgvector** (Postgres), **Pinecone**, **Milvus**, **LanceDB**.

### 10.3 Provider registry

- A `ProviderRegistry` resolves `punni.llm.provider` and `punni.vectorStore.provider` settings to concrete instances.
- Each adapter self-registers on activation; the UI enumerates available adapters in a dropdown.

### 10.4 Reranker interface (reserved)

```ts
export interface Reranker {
    rerank(query: string, candidates: Chunk[]): Promise<Chunk[]>;
}
```

### 10.5 Tool extensibility (reserved)

- Third-party extensions can contribute tools via a VS Code extension-to-extension API: `punni.registerTool(descriptor)`.
- Punni enforces the same permission model on contributed tools.

---

## 11. Tech Stack

| Layer | Choice | Rationale |
|---|---|---|
| Language | **TypeScript 5.x** | VS Code extension standard, strong typing for tool schemas. |
| Runtime | **Node.js 20 LTS** (bundled by VS Code) | |
| VS Code API | **^1.85.0** | Modern webview APIs, `LogOutputChannel`, `SecretStorage`. |
| Bundler | **esbuild** | Fast, zero-config, supports extension + webview entry points. |
| UI framework (webview) | **Preact + Vite** | Small bundle, React-like ergonomics; can swap for vanilla if needed. |
| UI components | `@vscode/webview-ui-toolkit` | Native VS Code look-and-feel. |
| Markdown rendering | `markdown-it` + `markdown-it-task-lists` | De-facto standard; task-list parsing for Loop Agent. |
| Markdown frontmatter | `gray-matter` | For optional task-file metadata. |
| File watching | `vscode.workspace.createFileSystemWatcher` + **chokidar** (fallback for large repos) | Native watcher can miss events on very large trees. |
| Qdrant client | **`@qdrant/js-client-rest`** | Official. |
| Ollama client | **native `fetch`** against `/api/chat`, `/api/embeddings` | No dep needed; keeps bundle small. |
| Hashing | `node:crypto` | |
| Tree-sitter | `web-tree-sitter` + per-language wasm | Code-aware chunking. |
| Testing | **Vitest** (unit) + `@vscode/test-electron` (integration) | Vitest is fast and ESM-native. |
| Lint / format | ESLint + Prettier | Standard. |

---

## 12. Project Structure

```
punni/
├── docs/
│   └── SPEC.md                         ← this document
├── src/
│   ├── extension.ts                    ← activate / deactivate, DI composition root
│   ├── config/
│   │   └── Settings.ts                 ← typed wrapper over workspace config
│   ├── modes/
│   │   ├── ModeRouter.ts               ← dispatches by mode
│   │   ├── ask.ts
│   │   ├── agent.ts                    ← tool-calling loop
│   │   ├── plan.ts                     ← structured-output planner
│   │   └── loopAgent.ts                ← task-list driver
│   ├── providers/
│   │   ├── LLMProvider.ts              ← interface + registry
│   │   └── ollama/
│   │       ├── OllamaProvider.ts
│   │       ├── chat.ts
│   │       └── embed.ts
│   ├── stores/
│   │   ├── VectorStore.ts              ← interface + registry
│   │   ├── qdrant/
│   │   │   └── QdrantStore.ts
│   │   └── memory/
│   │       ├── InMemoryStore.ts        ← dense cosine + BM25 hybrid
│   │       ├── BM25Index.ts
│   │       └── Persistence.ts          ← on-disk layout for fallback
│   ├── rag/
│   │   ├── Chunker.ts                  ← AST-aware + sliding window
│   │   ├── Embedder.ts                 ← batched calls, retries
│   │   ├── Retriever.ts                ← vector + lexical hybrid + MMR
│   │   ├── Indexer.ts                  ← file watcher, debounce, diff-upsert
│   │   └── ContextBuilder.ts           ← token-budget trimming, delimiters
│   ├── multimodal/
│   │   ├── AttachmentResolver.ts       ← routes attachments: VLM path vs inline text
│   │   ├── VlmClient.ts                ← calls Ollama multimodal /api/chat for images/PDFs
│   │   └── PdfRenderer.ts              ← pdfjs-dist page-to-PNG renderer
│   ├── tools/
│   │   ├── index.ts                    ← tool registry
│   │   ├── ToolRuntime.ts              ← execution + permission gate
│   │   ├── schemas/                    ← *.json schema per tool
│   │   └── impl/
│   │       ├── readFile.ts
│   │       ├── writeFile.ts
│   │       ├── editFile.ts
│   │       ├── listDirectory.ts
│   │       ├── searchCodebase.ts
│   │       ├── runTerminalCommand.ts
│   │       └── ragQuery.ts
│   ├── permissions/
│   │   ├── PermissionManager.ts
│   │   └── Sandbox.ts                  ← workspace-path resolver
│   ├── tasklist/
│   │   ├── Parser.ts                   ← markdown-it task-list extraction
│   │   ├── Writer.ts                   ← atomic writeback of " - [x]"
│   │   └── Walker.ts                   ← depth-first traversal
│   ├── ui/
│   │   ├── webview/
│   │   │   ├── index.html
│   │   │   ├── main.tsx                ← Preact entry
│   │   │   ├── components/
│   │   │   │   ├── ChatPanel.tsx
│   │   │   │   ├── ModeSwitcher.tsx
│   │   │   │   ├── MessageList.tsx
│   │   │   │   ├── ToolCard.tsx
│   │   │   │   ├── TaskList.tsx
│   │   │   │   └── AttachmentStrip.tsx ← image/PDF/text pill list + paste handler
│   │   │   └── rpc.ts                  ← typed postMessage bridge + SessionData / SessionMessage types
│   │   ├── SessionManager.ts           ← create / switch / delete / rename sessions; workspaceState persistence
│   │   ├── SidebarProvider.ts          ← Sessions tab webview tree with New / Switch / Delete / Rename actions
│   │   ├── statusBar.ts
│   │   └── commands.ts                 ← command palette registrations
│   ├── telemetry/
│   │   └── noop.ts                     ← reserved; no-ops in Phase 1
│   ├── logging/
│   │   └── channels.ts
│   └── util/
│       ├── hash.ts
│       ├── ignore.ts                   ← .gitignore + .punniignore
│       └── tokens.ts                   ← rough char→token estimator
├── test/
│   ├── unit/                           ← Vitest suites
│   └── integration/                    ← @vscode/test-electron
├── media/
│   └── icon.png                        ← activity bar icon
├── package.json
├── tsconfig.json
├── .eslintrc.json
├── .prettierrc
├── .gitignore
├── .vscodeignore
├── LICENSE
└── README.md
```

---

## 13. Testing Strategy

### 13.1 Unit tests (Vitest)

Coverage targets (Phase 1):

| Module | Target |
|---|---|
| `tasklist/Parser` & `Writer` | 100 % (critical; controls Loop Agent correctness) |
| `permissions/PermissionManager` & `Sandbox` | 100 % (security-critical) |
| `rag/Chunker` | ≥ 90 % |
| `rag/Indexer` diff logic | ≥ 90 % |
| `stores/memory/BM25Index` | ≥ 90 % |
| Everything else | ≥ 70 % |

### 13.2 Integration tests (`@vscode/test-electron`)

- Spin up a temporary workspace, activate the extension, simulate user actions, assert against webview state and file system side effects.
- **Smoke suite**: activate → open chat → Ask mode round-trip against a mock Ollama server.
- **Indexer suite**: create/modify/delete files → assert Qdrant (or fallback) contains expected chunks.
- **Loop Agent suite**: provide a 3-task Markdown file with a mock Ollama that returns canned tool calls → assert all three tasks get ticked.

### 13.3 Manual E2E

- F5 in VS Code → "Run Extension" → poke the UI against a real local Ollama + Qdrant (documented in `docs/DEV.md`, to be written).
- A `scripts/demo-workspace/` ships a small sample task file + sample code for manual regression.

### 13.4 Mocks

- `OllamaMockServer` — local HTTP server that returns canned responses per request signature, deterministic for CI.
- `QdrantMockStore` — in-memory implementation of `VectorStore` (reuses `InMemoryStore`).

---

## 14. Milestones / Roadmap

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M1: Scaffold** | Extension activates, chat webview renders, settings schema published, `OllamaProvider.healthCheck()` passes against a running Ollama. | User can open Punni panel and see "Ollama: OK". |
| **M2: Ask + Fallback RAG** | Ask mode, Chunker, Embedder, InMemoryStore, Retriever, ContextBuilder. Streaming responses. | Ask a question, get an answer grounded in workspace files. |
| **M3: Qdrant + Indexer** | QdrantStore, Indexer with diff-upsert, status bar progress, `Punni: Rebuild Index` command. | Index a 10 k-file repo; ask a question; cite the right file. |
| **M4: Agent mode + Tools** | ToolRuntime, all 7 tools, PermissionManager, Sandbox, tool cards in UI. | End-to-end: "add a README" → agent writes file after approval. |
| **M5: Plan mode** | Structured-output plan prompt, Plan renderer in webview, "Save as Markdown" action. | Plan mode produces a Markdown file consumable by Loop Agent. |
| **M6: Loop Agent** | Parser, Writer, Walker, arming modal, progress view, bypass logic, guardrails. | A 5-task file runs to completion on a demo repo. |
| **M7: Polish + Marketplace** | Icons, README, CHANGELOG, marketplace metadata, `.vsix` packaging, documentation site in `docs/`. | Publishable VSIX. |

Phase 2 milestones (not scoped here): multi-provider LLM, multi-vector-store, contributed tools, reranker.

---

## 15. Open Questions & Future Considerations

1. **Embedding model default** — `nomic-embed-text` (768-dim) is fast and Ollama-native, but `bge-large-en-v1.5` is higher quality at 1024-dim. Ship with `nomic-embed-text` default, surface easy switcher. Collection must be rebuilt on change.
2. **Multi-workspace behavior** — Phase 1 indexes only `workspaceFolders[0]`. Multi-root is deferred; the architecture supports per-folder collections but the UI does not expose folder selection yet.
3. **Large repo performance** — repos > 100 k files may need a shard-per-top-level-folder collection strategy; monitor in M3.
4. **Cross-encoder rerank** — local cross-encoders require either an ONNX runtime dep (~30 MB) or a Python sidecar. Decision deferred to Phase 2; Phase 1 ships a no-op reranker interface.
5. **Streaming tool calls** — Ollama's `/api/chat` streams content deltas; tool-call JSON must be buffered until complete. We treat any tool call as non-streamed for now; switch to incremental parsing if providers (Phase 2) support partial tool calls natively.
6. **Task file conflict handling** — if the user edits the task file while Loop Agent is running (outside Punni), we pause and prompt. A future enhancement could do a three-way merge.
7. **Undo semantics for autonomous edits** — VS Code's per-file undo stack covers editor edits but not file creations / deletions / `run_terminal_command` side effects. Phase 2 may add a "Punni session snapshot" using `git stash`-style bundles.
8. **Telemetry opt-in** — the reserved `punni.telemetry.enabled` setting ships as `false` with all code paths no-op; if the community wants usage analytics later, the plumbing is in place.
9. **Model capabilities detection** — some Ollama models do not support function/tool calling well. We should probe via a capability matrix shipped with known-good models and warn when the user picks a weak one.
10. **Context-window-aware retrieval** — `punni.rag.maxContextTokens` currently assumes a generous budget; smarter adaptation per model's actual context window is a Phase 2 item.
11. **Multi-turn LLM conversation history** — `SessionData.messages` stores full per-session conversation history in the UI, but LLM calls are currently single-turn (only the current user query + RAG context are sent). Phase 2 should thread prior turns into the `messages` array sent to the LLM, trimmed to fit the model's context window.

---

## Appendix A — Glossary

| Term | Meaning |
|---|---|
| **Chunk** | A slice of file content with metadata, the unit of embedding and retrieval. |
| **Collection** | A Qdrant namespace holding all chunks for one workspace. |
| **RAG** | Retrieval-Augmented Generation — injecting retrieved context into an LLM prompt. |
| **MMR** | Maximal Marginal Relevance — a re-ranking technique that rewards diversity. |
| **BM25** | Classic probabilistic lexical ranking; robust for rare identifiers. |
| **Tool** | A callable primitive the LLM can invoke (read a file, run a command, …). |
| **Mode** | A user-selected operating envelope: Ask, Agent, Plan, or Loop Agent. |
| **Bypass (Loop Agent)** | Session-scoped flag that suppresses per-action permission prompts for allowlisted tools. |
| **VLM** | Vision-Language Model — a multimodal LLM capable of understanding both images and text (e.g. LLaVA, Moondream, BakLLaVA). |
| **Attachment** | A file (image, PDF, or text) the user adds to a chat message to provide additional context. |

## Appendix B — Example `.punniignore`

```
# Build artifacts
dist/
out/
build/
coverage/

# Large generated files
*.map
*.min.js

# Vendored deps
vendor/
third_party/

# Anything Punni should treat as binary and skip during RAG indexing
# Note: *.pdf is NOT listed here by default — remove the entry below if you want
# Punni to index PDF text via pdfjs-dist. PDFs attached directly to a chat message
# are always processed by the VLM pipeline regardless of this setting.
*.docx
*.xlsx
```

## Appendix C — Example task file for Loop Agent

```markdown
# Sprint 42 — Authentication

## Endpoints

- [ ] Implement POST /auth/login
  - accepts `{email, password}`
  - returns `{accessToken, refreshToken}`
  - rate-limit 5/min per IP
- [ ] Implement POST /auth/signup
  - validates email format and password strength
- [ ] Implement POST /auth/refresh
- [ ] Implement POST /auth/logout (revokes refresh token)

## Infrastructure

- [ ] Add rate-limit middleware with in-memory store
- [ ] Add request-logging middleware

## Documentation

- [ ] Update OpenAPI schema under `docs/openapi.yaml`
- [ ] Update `README.md` with auth section
```

---

*End of specification.*
