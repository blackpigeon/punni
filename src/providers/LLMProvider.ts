// LLMProvider interface — abstract contract every chat/embedding backend must implement.
// Phase 1 implementation: OllamaProvider.
// Phase 2 candidates: OpenAI-compatible, Anthropic, Gemini, Azure OpenAI.
// See docs/SPEC.md §10.1.

export interface ModelInfo {
    id: string;
    name: string;
    contextWindow?: number;
    dimensions?: number; // for embedding models
}

export interface HealthStatus {
    ok: boolean;
    message?: string;
    latencyMs?: number;
}

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    toolCallId?: string;
    toolName?: string;
}

export interface ChatRequest {
    model: string;
    messages: ChatMessage[];
    tools?: unknown[]; // JSON Schema tool definitions
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
}

export interface ChatDelta {
    contentDelta?: string;
    toolCall?: { id: string; name: string; arguments: string };
    finishReason?: 'stop' | 'tool_calls' | 'length' | 'error';
}

export interface EmbedRequest {
    model: string;
    input: string[];
    signal?: AbortSignal;
}

export interface LLMProvider {
    readonly id: string;
    healthCheck(): Promise<HealthStatus>;
    listChatModels(): Promise<ModelInfo[]>;
    listEmbeddingModels(): Promise<ModelInfo[]>;
    chat(req: ChatRequest): AsyncIterable<ChatDelta>;
    embed(req: EmbedRequest): Promise<number[][]>;
}
