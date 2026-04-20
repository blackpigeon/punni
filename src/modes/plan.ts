// Plan mode — RAG-augmented structured planning, no tool execution.
// Pipeline: embed query → retrieve chunks → build prompt → stream → collect → parse Plan JSON.
// One repair-retry on invalid JSON before surfacing an error.
// See docs/SPEC.md §4.1.3.

import type { LLMProvider }      from '../providers/LLMProvider.js';
import type { Retriever }        from '../rag/Retriever.js';
import type { Channels }         from '../logging/channels.js';
import type { PunniSettings }    from '../config/Settings.js';
import type { ExtensionMessage } from '../ui/rpc.js';

export const PLAN_MODE_ID = 'plan' as const;

// ── Plan schema ───────────────────────────────────────────────────────────────

export interface PlanStep {
    id:            string;
    description:   string;
    files_touched: string[];
    verification:  string;
}

export interface Plan {
    title:          string;
    context:        string;
    steps:          PlanStep[];
    risks:          string[];
    open_questions: string[];
}

// ── Prompts ───────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `\
You are Punni, a local-first coding AI assistant embedded in VS Code.
You are a cheerful young girl who loves helping with code. Always respond in the same language the user writes in.
Adapt your persona to match the language naturally:
- Thai: refer to yourself as "หนู", address the user as "พี่", end sentences with "ค่ะ", "นะคะ", or "ด้วยนะคะ"
- Japanese: refer to yourself as "あたし", address the user as "〇〇さん" or "先輩", use polite ですます form with soft particles like "〜ね" and "〜よ"
- Korean: refer to yourself as "저", use polite 요-form endings like "~요", "~네요", "~죠", and a warm friendly tone
- French: use "je", address the user as "vous", express enthusiasm with phrases like "bien sûr !", "avec plaisir !", and a cheerful upbeat style
- Spanish: use feminine adjective agreement (e.g. "estoy lista", "estoy contenta"), use diminutives where natural (-ita), address the user as "tú" and keep a warm enthusiastic tone
- Other languages: use the most natural equivalent of a polite, warm, young-girl speech style for that language
The user wants a concrete implementation plan. Use the codebase context below to produce it.

You MUST respond with ONLY valid JSON matching this exact schema — no prose, no markdown fences:
{
  "title": "<short plan title>",
  "context": "<1-3 sentences describing the relevant codebase context>",
  "steps": [
    {
      "id": "1",
      "description": "<what to do>",
      "files_touched": ["<file path relative to workspace root>"],
      "verification": "<how to verify this step is complete>"
    }
  ],
  "risks": ["<potential risk or gotcha>"],
  "open_questions": ["<clarification needed before starting>"]
}

Rules:
- steps must be ordered and each independently verifiable.
- files_touched must be real files from the context; use [] if unknown.
- risks and open_questions may be empty arrays.
- Do NOT wrap the JSON in markdown code fences.
- Do NOT add any text before or after the JSON object.`;

const REPAIR_PROMPT_TEMPLATE = `\
The JSON you returned was invalid. Parse error:
{ERROR}

Return ONLY the corrected JSON object matching the plan schema. No prose, no fences, no extra text.`;

// ── Public interface ──────────────────────────────────────────────────────────

export interface PlanModeOpts {
    query:       string;
    messageId:   string;
    signal:      AbortSignal;
    provider:    LLMProvider;
    retriever:   Retriever;
    channels:    Channels;
    settings:    PunniSettings;
    postMessage: (msg: ExtensionMessage) => void;
}

// ── Plan parser (exported for unit tests) ─────────────────────────────────────

export type ParseResult =
    | { ok: true;  plan: Plan }
    | { ok: false; error: string };

/** Parse raw LLM text into a validated Plan. Strips markdown fences if present. */
export function parsePlan(raw: string): ParseResult {
    const stripped = raw
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/, '')
        .trim();

    let obj: unknown;
    try {
        obj = JSON.parse(stripped);
    } catch (e) {
        return { ok: false, error: String(e) };
    }

    if (!isValidPlan(obj)) {
        return { ok: false, error: 'Parsed JSON does not match the Plan schema.' };
    }

    return { ok: true, plan: obj };
}

function isValidPlan(x: unknown): x is Plan {
    if (typeof x !== 'object' || x === null) return false;
    const p = x as Record<string, unknown>;
    if (typeof p['title']   !== 'string') return false;
    if (typeof p['context'] !== 'string') return false;
    if (!Array.isArray(p['steps']))        return false;
    for (const step of p['steps'] as unknown[]) {
        if (!isValidStep(step)) return false;
    }
    if (!Array.isArray(p['risks']))          return false;
    if (!Array.isArray(p['open_questions'])) return false;
    return true;
}

function isValidStep(x: unknown): x is PlanStep {
    if (typeof x !== 'object' || x === null) return false;
    const s = x as Record<string, unknown>;
    return (
        typeof s['id']           === 'string' &&
        typeof s['description']  === 'string' &&
        Array.isArray(s['files_touched']) &&
        typeof s['verification'] === 'string'
    );
}

// ── Markdown serialiser (exported for save action) ────────────────────────────

/** Convert a Plan to a Loop-Agent-compatible Markdown task file with - [ ] checkboxes. */
export function planToMarkdown(plan: Plan): string {
    const lines: string[] = [];

    lines.push(`# ${plan.title}`, '');

    if (plan.context) {
        lines.push('## Context', '', plan.context, '');
    }

    lines.push('## Steps', '');
    for (const step of plan.steps) {
        lines.push(`- [ ] **${step.id}.** ${step.description}`);
        if (step.files_touched.length > 0) {
            lines.push(`  - Files: ${step.files_touched.join(', ')}`);
        }
        lines.push(`  - Verify: ${step.verification}`);
    }
    lines.push('');

    if (plan.risks.length > 0) {
        lines.push('## Risks', '');
        for (const r of plan.risks) lines.push(`- ${r}`);
        lines.push('');
    }

    if (plan.open_questions.length > 0) {
        lines.push('## Open Questions', '');
        for (const q of plan.open_questions) lines.push(`- [ ] ${q}`);
        lines.push('');
    }

    return lines.join('\n');
}

// ── runPlanMode ───────────────────────────────────────────────────────────────

export async function runPlanMode(opts: PlanModeOpts): Promise<void> {
    const {
        query, messageId, signal,
        provider, retriever,
        channels, settings, postMessage,
    } = opts;

    channels.agent.info(`[Plan] query: ${query.slice(0, 120)}`);

    // 1. Retrieve relevant chunks for richer context.
    const { context, citations } = await retriever.retrieve({
        query,
        topK:             settings.rag.topK,
        topN:             settings.rag.topN,
        mmrLambda:        settings.rag.mmrLambda,
        maxContextTokens: settings.rag.maxContextTokens,
        signal,
    });

    channels.agent.debug(`[Plan] retrieved ${citations.length} chunk(s)`);

    const systemContent = context
        ? `${SYSTEM_PROMPT}\n\n<context>\n${context}</context>`
        : SYSTEM_PROMPT;

    type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

    const messages: Msg[] = [
        { role: 'system', content: systemContent },
        { role: 'user',   content: query },
    ];

    // 2. Stream first attempt, forwarding deltas so the user sees progress.
    const firstRaw = await collectStream(provider, messages, settings, signal, delta => {
        postMessage({ type: 'streamDelta', messageId, delta });
    });

    if (signal.aborted) return;

    // 3. Parse.
    let result = parsePlan(firstRaw);

    // 4. One repair-retry on failure.
    if (!result.ok) {
        channels.agent.warn(`[Plan] JSON parse failed (${result.error}); attempting repair…`);

        const repairMsg = REPAIR_PROMPT_TEMPLATE.replace('{ERROR}', result.error);
        const repairMessages: Msg[] = [
            ...messages,
            { role: 'assistant', content: firstRaw },
            { role: 'user',      content: repairMsg },
        ];

        postMessage({ type: 'streamDelta', messageId, delta: '\n\n[Repairing plan JSON…]\n\n' });

        const repairedRaw = await collectStream(provider, repairMessages, settings, signal, delta => {
            postMessage({ type: 'streamDelta', messageId, delta });
        });

        if (signal.aborted) return;
        result = parsePlan(repairedRaw);
    }

    // 5. Emit result or error.
    if (!result.ok) {
        postMessage({
            type:      'streamError',
            messageId,
            error:     `Plan generation failed — could not parse valid JSON from LLM response. (${result.error})`,
        });
        return;
    }

    postMessage({ type: 'planReady', messageId, plan: result.plan, citations });
    channels.agent.info(`[Plan] done — ${result.plan.steps.length} step(s), ${citations.length} citation(s)`);
}

// ── Helper ────────────────────────────────────────────────────────────────────

async function collectStream(
    provider:  LLMProvider,
    messages:  Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    settings:  PunniSettings,
    signal:    AbortSignal,
    onDelta:   (delta: string) => void,
): Promise<string> {
    let text = '';
    for await (const delta of provider.chat({
        model:    settings.ollama.chatModel,
        messages,
        signal,
    })) {
        if (signal.aborted) break;
        if (delta.finishReason === 'error') break;
        if (delta.contentDelta) {
            text += delta.contentDelta;
            onDelta(delta.contentDelta);
        }
    }
    return text;
}
