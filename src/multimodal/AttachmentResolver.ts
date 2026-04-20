// AttachmentResolver — routes attachments through the correct pipeline.
//
//   image (png/jpg/gif/webp)
//     → step 1: ask chat model for VLM intent query
//     → step 2: send images + intent to VLM for visual context
//     → returns assembled context block
//
//   pdf
//     → regex-based text extraction (no external deps)
//     → returns text context block (or a note if image-only PDF)
//
//   text / code / markdown
//     → read UTF-8 contents
//     → returns inline context block directly (no VLM needed)
//
// See docs/SPEC.md §4.8.

import { analyzeImagesWithVlm, getVlmIntent } from './VlmClient.js';
import { extractPdfText }                      from './PdfRenderer.js';
import type { PunniSettings }                  from '../config/Settings.js';
import type { Channels }                        from '../logging/channels.js';

// ── StoredAttachment ──────────────────────────────────────────────────────────

/** In-memory record of a file the user has attached to the current message. */
export interface StoredAttachment {
    id:       string;
    name:     string;
    kind:     'image' | 'pdf' | 'text';
    mimeType: string;
    data:     Buffer;
}

// ── Resolver ──────────────────────────────────────────────────────────────────

export interface ResolveOpts {
    attachments: StoredAttachment[];
    userQuery:   string;
    settings:    PunniSettings;
    channels?:   Channels;
    signal?:     AbortSignal;
}

/**
 * Process all attachments and return a single assembled context string
 * ready to be prepended to the RAG context in the prompt.
 * Returns an empty string when there are no attachments.
 */
export async function resolveAttachments(opts: ResolveOpts): Promise<string> {
    const { attachments, userQuery, settings, channels, signal } = opts;

    if (attachments.length === 0) return '';

    const contextParts: string[] = [];

    const images = attachments.filter(a => a.kind === 'image');
    const pdfs   = attachments.filter(a => a.kind === 'pdf');
    const texts  = attachments.filter(a => a.kind === 'text');

    // ── Text files — inline directly, no VLM ─────────────────────────────────

    for (const att of texts) {
        channels?.agent.debug(`[Attachment] inline text: ${att.name}`);
        const content = att.data.toString('utf-8');
        contextParts.push(
            `=== attachment: ${att.name} ===\n${content}\n=== end ===`,
        );
    }

    // ── PDF files — text extraction, no VLM ──────────────────────────────────

    for (const att of pdfs) {
        channels?.agent.debug(`[Attachment] PDF text extraction: ${att.name}`);
        const text = extractPdfText(att.data, settings.vlm.pdfMaxPages);
        if (text.trim().length > 0) {
            contextParts.push(
                `=== attachment: ${att.name} (PDF text) ===\n${text}\n=== end ===`,
            );
        } else {
            contextParts.push(
                `=== attachment: ${att.name} (PDF) ===\n` +
                `[No extractable text found. This may be an image-only (scanned) PDF.]\n` +
                `=== end ===`,
            );
        }
    }

    // ── Image files — VLM pipeline ────────────────────────────────────────────
    // When punni.vlm.model is unset, fall back to the chat model. Many chat
    // models (llava, llama3.2-vision, qwen2-vl, etc.) already support vision,
    // so the fallback is often the right call — we only bail when Ollama
    // actually returns an error.

    if (images.length > 0) {
        const vlmModel  = settings.vlm.model.trim() || settings.ollama.chatModel;
        const ollamaUrl = settings.ollama.url;
        const timeoutMs = settings.ollama.requestTimeoutMs;
        const names     = images.map(a => a.name).join(', ');
        const imageBase64s = images.map(a => a.data.toString('base64'));

        channels?.agent.info(
            `[Attachment] ${images.length} image(s) → VLM (${vlmModel}); ` +
            `sizes=${images.map(a => a.data.length).join(',')}B; ` +
            `base64_sizes=${imageBase64s.map(s => s.length).join(',')}B`,
        );

        // Step 1: intent analysis — what visual context does the user need?
        let vlmQuery = userQuery;
        try {
            vlmQuery = await getVlmIntent({
                userQuery,
                ollamaUrl,
                chatModel:        settings.ollama.chatModel,
                requestTimeoutMs: timeoutMs,
                signal,
            });
            channels?.agent.debug(`[Attachment] VLM intent: ${vlmQuery}`);
        } catch (err) {
            channels?.agent.warn(`[Attachment] VLM intent failed, using original query: ${err}`);
        }

        // Step 2: send images to VLM.
        let vlmContext = '';
        let vlmFailed  = false;
        try {
            vlmContext = await analyzeImagesWithVlm({
                ollamaUrl,
                model:            vlmModel,
                query:            vlmQuery,
                images:           imageBase64s,
                requestTimeoutMs: timeoutMs,
                signal,
            });
            channels?.agent.info(`[Attachment] VLM context length: ${vlmContext.length}`);
        } catch (err) {
            vlmFailed = true;
            channels?.agent.warn(`[Attachment] VLM call failed: ${err}`);
        }

        if (vlmFailed) {
            contextParts.push(
                `[note] ${images.length} image file(s) attached (${names}) — ` +
                `model "${vlmModel}" could not process them. ` +
                `Reply in the user's language and persona, acknowledge the image(s), ` +
                `and suggest configuring punni.vlm.model to a vision-capable Ollama tag.`,
            );
        } else {
            contextParts.push(
                `=== attachment: ${names} (VLM analysis) ===\n${vlmContext}\n=== end ===`,
            );
        }
    }

    return contextParts.join('\n\n');
}

/** True if any of the given attachments is an image. */
export function hasImageAttachment(atts: StoredAttachment[]): boolean {
    return atts.some(a => a.kind === 'image');
}

// ── Helpers for extension.ts ──────────────────────────────────────────────────

/** Classify a file extension into an attachment kind. */
export function classifyExtension(ext: string): 'image' | 'pdf' | 'text' {
    const lower = ext.toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(lower)) return 'image';
    if (lower === '.pdf') return 'pdf';
    return 'text';
}

/** Derive a MIME type from a file extension. */
export function mimeFromExt(ext: string): string {
    switch (ext.toLowerCase()) {
        case '.png':  return 'image/png';
        case '.jpg':
        case '.jpeg': return 'image/jpeg';
        case '.gif':  return 'image/gif';
        case '.webp': return 'image/webp';
        case '.pdf':  return 'application/pdf';
        default:      return 'text/plain';
    }
}
