// VlmClient — calls Ollama's multimodal /api/chat endpoint to analyse images.
// Receives base64-encoded image data and a text query; returns a text description.
// Used exclusively by AttachmentResolver for image/PDF visual context extraction.
// See docs/SPEC.md §4.8.2.

export interface VlmAnalysisOpts {
    ollamaUrl:        string;
    model:            string;
    query:            string;
    /** Base64-encoded image data (no data-URL prefix). One entry per image. */
    images:           string[];
    requestTimeoutMs: number;
    signal?:          AbortSignal;
}

interface OllamaChatResponse {
    message?: { content?: string };
}

/**
 * Send images + query to a vision-language model via Ollama.
 * Returns the model's textual description / analysis.
 */
export async function analyzeImagesWithVlm(opts: VlmAnalysisOpts): Promise<string> {
    const { ollamaUrl, model, query, images, requestTimeoutMs, signal } = opts;

    const controller = new AbortController();
    const timeout    = setTimeout(() => controller.abort(), requestTimeoutMs);
    const combined   = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;

    const body = {
        model,
        messages: [{
            role:    'user',
            content: query,
            images,
        }],
        stream:  false,
        options: { temperature: 0.2 },
    };

    try {
        const res = await fetch(
            `${ollamaUrl.replace(/\/$/, '')}/api/chat`,
            {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify(body),
                signal:  combined,
            },
        );

        if (!res.ok) {
            throw new Error(`Ollama VLM HTTP ${res.status}`);
        }

        const json = await res.json() as OllamaChatResponse;
        return json.message?.content?.trim() ?? '';
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Ask the chat model what visual/document context it needs from the attached
 * file(s) in order to answer the user's question.
 * Returns a concise "VLM query" string.  Falls back to the original query on error.
 */
export async function getVlmIntent(opts: {
    userQuery:        string;
    ollamaUrl:        string;
    chatModel:        string;
    requestTimeoutMs: number;
    signal?:          AbortSignal;
}): Promise<string> {
    const { userQuery, ollamaUrl, chatModel, requestTimeoutMs, signal } = opts;

    const metaPrompt =
        `The user asked: "${userQuery}"\n\n` +
        `They also attached one or more image or document files.\n` +
        `In one concise sentence, describe exactly what visual or document context ` +
        `should be extracted from the attached file(s) to best answer their question.\n` +
        `Reply with only the extraction query — nothing else.`;

    const controller = new AbortController();
    const timeout    = setTimeout(() => controller.abort(), requestTimeoutMs);
    const combined   = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;

    try {
        const res = await fetch(
            `${ollamaUrl.replace(/\/$/, '')}/api/chat`,
            {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                    model:    chatModel,
                    messages: [{ role: 'user', content: metaPrompt }],
                    stream:   false,
                    options:  { temperature: 0.1 },
                }),
                signal: combined,
            },
        );

        if (!res.ok) return userQuery;

        const json = await res.json() as OllamaChatResponse;
        const intent = json.message?.content?.trim();
        return intent && intent.length > 0 ? intent : userQuery;
    } catch {
        return userQuery; // silent fallback
    } finally {
        clearTimeout(timeout);
    }
}
