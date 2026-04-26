// OllamaProvider — Phase 1 LLM backend.
// See docs/SPEC.md §10.1 and §11 for design rationale.
// M1: healthCheck, listChatModels, listEmbeddingModels.
// M2: chat streaming and embed.

import type {
    ChatDelta,
    ChatRequest,
    EmbedRequest,
    HealthStatus,
    LLMProvider,
    ModelInfo,
} from '../LLMProvider.js';
import { withRetry } from '../../util/retry.js';

export interface OllamaConfig {
    url: string;
    requestTimeoutMs: number;
    keepAliveSec: number;
}

const CHAT_STREAM_MIN_TIMEOUT_MS = 10 * 60_000;

// ── Ollama wire types ─────────────────────────────────────────────────────────

interface OllamaModelDetails {
    parent_model: string;
    format: string;
    family: string;
    families: string[] | null;
    parameter_size: string;
    quantization_level: string;
}

interface OllamaModelEntry {
    name: string;
    model: string;
    modified_at: string;
    size: number;
    digest: string;
    details: OllamaModelDetails;
}

interface OllamaTagsResponse {
    models: OllamaModelEntry[];
}

interface OllamaChatChunk {
    model: string;
    created_at: string;
    message?: {
        role: string;
        content: string;
        tool_calls?: Array<{
            function: { name: string; arguments: Record<string, unknown> };
        }>;
    };
    done: boolean;
    done_reason?: string;
    error?: string;
}

interface OllamaEmbedResponse {
    embeddings?: number[][]; // /api/embed  (Ollama ≥ 0.1.40)
    embedding?: number[]; // /api/embeddings (legacy)
}

// ── Embedding model classification ───────────────────────────────────────────

const EMBED_NAME_PATTERNS = ['embed', 'minilm', 'bge-', 'e5-', 'gte-', 'snowflake-arctic'] as const;
const EMBED_FAMILY_PATTERNS = ['bert', 'nomic-bert'] as const;

function isEmbeddingModel(entry: OllamaModelEntry): boolean {
    const nameLower = entry.name.toLowerCase();
    if (EMBED_NAME_PATTERNS.some((p) => nameLower.includes(p))) return true;

    const family = entry.details?.family?.toLowerCase() ?? '';
    const families = entry.details?.families ?? [];

    return (
        EMBED_FAMILY_PATTERNS.some((p) => family.includes(p)) ||
        families.some((f) => EMBED_FAMILY_PATTERNS.some((p) => f.toLowerCase().includes(p)))
    );
}

function toModelInfo(entry: OllamaModelEntry): ModelInfo {
    return { id: entry.name, name: entry.name };
}

// ── Provider ──────────────────────────────────────────────────────────────────

export class OllamaProvider implements LLMProvider {
    readonly id = 'ollama';

    private readonly config: OllamaConfig;
    private readonly apiBases: string[];

    constructor(config: OllamaConfig) {
        this.config = config;
        this.apiBases = buildApiBases(config.url);
    }

    // ── Health & model listing ─────────────────────────────────────────────

    async healthCheck(): Promise<HealthStatus> {
        const start = Date.now();
        try {
            const res = await this.fetchTags();
            if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
            return { ok: true, latencyMs: Date.now() - start };
        } catch (err) {
            return { ok: false, message: String(err) };
        }
    }

    async listChatModels(): Promise<ModelInfo[]> {
        const tags = await this.fetchAndParseTags();
        return tags.models.filter((m) => !isEmbeddingModel(m)).map(toModelInfo);
    }

    async listEmbeddingModels(): Promise<ModelInfo[]> {
        const tags = await this.fetchAndParseTags();
        return tags.models.filter(isEmbeddingModel).map(toModelInfo);
    }

    // ── Chat streaming ────────────────────────────────────────────────────

    async *chat(req: ChatRequest): AsyncIterable<ChatDelta> {
        const body: Record<string, unknown> = {
            model: req.model,
            messages: req.messages.map((m) => {
                if (m.toolCalls && m.toolCalls.length > 0) {
                    return {
                        role: m.role,
                        content: m.content,
                        tool_calls: m.toolCalls.map((tc) => ({
                            function: { name: tc.name, arguments: tc.arguments },
                        })),
                    };
                }
                if (m.role === 'tool') {
                    return { role: 'tool', content: m.content };
                }
                return { role: m.role, content: m.content };
            }),
            stream: true,
            keep_alive: `${this.config.keepAliveSec}s`,
            options: {
                temperature: req.temperature ?? 0.7,
                ...(req.maxTokens !== undefined ? { num_predict: req.maxTokens } : {}),
            },
        };
        if (req.tools) body['tools'] = req.tools;
        if (req.format) body['format'] = req.format;

        const res = await this.post('chat', body, req.signal);

        if (!res.ok) {
            yield { finishReason: 'error', contentDelta: `Ollama HTTP ${res.status}` };
            return;
        }

        if (!res.body) {
            yield { finishReason: 'error', contentDelta: 'No response body' };
            return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    const chunk = JSON.parse(trimmed) as OllamaChatChunk;
                    yield* parseChatChunk(chunk);
                }
            }

            if (buffer.trim()) {
                const chunk = JSON.parse(buffer.trim()) as OllamaChatChunk;
                yield* parseChatChunk(chunk);
            }
        } finally {
            reader.releaseLock();
        }
    }

    // ── Embeddings ────────────────────────────────────────────────────────

    async embed(req: EmbedRequest): Promise<number[][]> {
        return withRetry(
            async () => {
                // Try modern batch endpoint (/api/embed, Ollama ≥ 0.1.40).
                const res = await this.post(
                    'embed',
                    {
                        model: req.model,
                        input: req.input,
                        keep_alive: `${this.config.keepAliveSec}s`,
                    },
                    req.signal
                );

                if (res.ok) {
                    const json = (await res.json()) as OllamaEmbedResponse;
                    if (json.embeddings) return json.embeddings;
                    if (json.embedding) return [json.embedding];
                    throw new Error(`Unexpected /api/embed response shape`);
                }

                // If the route itself doesn't exist (very old Ollama), fall back to
                // the legacy per-prompt endpoint.  For any other error (model not
                // found, server error, …) surface the Ollama error message directly.
                if (res.status !== 404) {
                    let msg = `Ollama /api/embed HTTP ${res.status}`;
                    try {
                        const body = (await res.json()) as { error?: string };
                        if (body.error) msg = `Ollama embed error: ${body.error}`;
                    } catch {
                        /* ignore parse failure */
                    }
                    throw new Error(msg);
                }

                // 404 → endpoint not present → legacy fallback.
                const vectors = await Promise.all(
                    req.input.map((prompt) => this.embedLegacy(req.model, prompt, req.signal))
                );
                return vectors;
            },
            { signal: req.signal }
        );
    }

    // ── Private helpers ───────────────────────────────────────────────────

    private async post(endpoint: string, body: unknown, signal?: AbortSignal): Promise<Response> {
        const timeoutMs =
            endpoint === 'chat' && isStreamingChatBody(body)
                ? Math.max(this.config.requestTimeoutMs, CHAT_STREAM_MIN_TIMEOUT_MS)
                : this.config.requestTimeoutMs;

        return this.fetchWithFallback(
            endpoint,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            },
            signal,
            timeoutMs
        );
    }

    private async embedLegacy(
        model: string,
        prompt: string,
        signal?: AbortSignal
    ): Promise<number[]> {
        const res = await this.post('embeddings', { model, prompt }, signal);
        if (!res.ok) throw new Error(`Ollama /api/embeddings HTTP ${res.status}`);
        const json = (await res.json()) as OllamaEmbedResponse;
        if (json.embedding) return json.embedding;
        throw new Error('Unexpected /api/embeddings response shape');
    }

    private async fetchTags(signal?: AbortSignal): Promise<Response> {
        return this.fetchWithFallback('tags', {}, signal, this.config.requestTimeoutMs);
    }

    private async fetchAndParseTags(): Promise<OllamaTagsResponse> {
        return withRetry(async () => {
            const res = await this.fetchTags();
            if (!res.ok) throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
            return res.json() as Promise<OllamaTagsResponse>;
        });
    }

    private async fetchWithFallback(
        endpoint: string,
        init: RequestInit,
        signal?: AbortSignal,
        timeoutMs: number = this.config.requestTimeoutMs
    ): Promise<Response> {
        const errors: string[] = [];

        for (const base of this.apiBases) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), timeoutMs);
            const combined = signal
                ? AbortSignal.any([signal, controller.signal])
                : controller.signal;

            try {
                return await fetch(`${base}/api/${endpoint}`, {
                    ...init,
                    signal: combined,
                });
            } catch (err) {
                if (signal?.aborted) {
                    throw err;
                }

                if (controller.signal.aborted) {
                    throw new Error(
                        `Ollama request timed out after ${timeoutMs}ms at ${base}/api/${endpoint}. Consider increasing punni.ollama.requestTimeoutMs or using a smaller chat model.`
                    );
                }

                errors.push(`${base}: ${formatError(err)}`);
            } finally {
                clearTimeout(timeout);
            }
        }

        throw new Error(
            [
                `Unable to reach Ollama at ${this.apiBases.join(' or ')}.`,
                'Ensure Ollama is running (run: ollama serve).',
                'You can also set punni.ollama.url in VS Code settings.',
                errors.length > 0 ? `Details: ${errors.join(' | ')}` : '',
            ]
                .filter(Boolean)
                .join(' ')
        );
    }
}

// ── Chunk parser ──────────────────────────────────────────────────────────────

function* parseChatChunk(chunk: OllamaChatChunk): Iterable<ChatDelta> {
    if (chunk.error) {
        yield { finishReason: 'error' };
        return;
    }

    if (chunk.message?.content) {
        yield { contentDelta: chunk.message.content };
    }

    if (chunk.message?.tool_calls) {
        for (const tc of chunk.message.tool_calls) {
            yield {
                toolCall: {
                    id: globalThis.crypto.randomUUID(),
                    name: tc.function.name,
                    arguments: JSON.stringify(tc.function.arguments),
                },
            };
        }
    }

    if (chunk.done) {
        const reason = chunk.done_reason === 'length' ? 'length' : 'stop';
        yield { finishReason: reason };
    }
}

function buildApiBases(rawUrl: string): string[] {
    const normalized = rawUrl.trim().replace(/\/$/, '');
    const bases = [normalized];

    try {
        const parsed = new URL(normalized);
        if (parsed.hostname === 'localhost') {
            parsed.hostname = '127.0.0.1';
            bases.push(parsed.toString().replace(/\/$/, ''));
        } else if (parsed.hostname === '127.0.0.1') {
            parsed.hostname = 'localhost';
            bases.push(parsed.toString().replace(/\/$/, ''));
        }
    } catch {
        // Keep the configured URL as-is if it is not a valid absolute URL.
    }

    return [...new Set(bases)];
}

function formatError(err: unknown): string {
    if (err instanceof Error) return err.message;
    return String(err);
}

function isStreamingChatBody(body: unknown): boolean {
    if (!body || typeof body !== 'object') return false;
    const stream = (body as { stream?: unknown }).stream;
    return stream === true;
}
