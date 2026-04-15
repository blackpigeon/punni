# Punni

**Punni** is a local-first agentic coding AI for Visual Studio Code.
It pairs a local LLM (via **Ollama**) with a local vector database (**Qdrant**, optional) to deliver a GitHub Copilot-style experience without sending your source code to any cloud.

## Status

🚧 **Early development.** The specification is complete; implementation is scaffolded. See the roadmap in [`docs/SPEC.md`](docs/SPEC.md#14-milestones--roadmap).

## Modes

| Mode | What it does |
|---|---|
| **Ask** | RAG-grounded Q&A over your workspace. No tool calls. |
| **Agent** | Autonomous tool use (read/write files, run commands) with per-action approval. |
| **Plan** | Produces a structured implementation plan without executing. |
| **Loop Agent** | Picks a Markdown task checklist and drives every `- [ ]` to `- [x]` unattended, with explicit permission-bypass arming. |

## Architecture in one line

> File watcher → AST-aware chunker → Ollama embeddings → Qdrant (or in-memory fallback) → hybrid retrieval → Ollama chat → tool runtime → back to you.

## Phase 1 scope

- Ollama as the only LLM backend.
- Qdrant as the only vector store, with a fully functional in-memory + BM25 fallback when no Qdrant URL is configured.
- All four modes above.

Additional LLMs (OpenAI-compatible, Anthropic, Gemini, …) and additional vector stores (Chroma, Weaviate, pgvector, …) are explicitly deferred to Phase 2 via the provider/store abstractions already present in the codebase.

## Documentation

- 📖 [**Full specification** — `docs/SPEC.md`](docs/SPEC.md)

## License

MIT — see [`LICENSE`](LICENSE).
