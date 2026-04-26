// Agent mode — LLM-driven tool-calling loop with per-action permission prompts.
// Loop: build messages → stream LLM → collect tool calls → execute → append results → repeat.
// Respects punni.agent.maxIterations; pauses UI when cap is hit.
// See docs/SPEC.md §4.1.2.

import type { LLMProvider, ChatMessage, ToolCallSpec } from '../providers/LLMProvider.js';
import type { Retriever } from '../rag/Retriever.js';
import type { Channels } from '../logging/channels.js';
import type { PunniSettings } from '../config/Settings.js';
import type { ExtensionMessage, AgentRole } from '../ui/rpc.js';
import type { ToolRuntime, ToolCall } from '../tools/ToolRuntime.js';
import type { StoredAttachment } from '../multimodal/AttachmentResolver.js';
import { resolveAttachments } from '../multimodal/AttachmentResolver.js';

// ── Schemas loaded once at module level ───────────────────────────────────────

import readFileSchema from '../tools/schemas/read_file.json';
import writeFileSchema from '../tools/schemas/write_file.json';
import editFileSchema from '../tools/schemas/edit_file.json';
import listDirectorySchema from '../tools/schemas/list_directory.json';
import searchCodebaseSchema from '../tools/schemas/search_codebase.json';
import runTerminalSchema from '../tools/schemas/run_terminal_command.json';
import ragQuerySchema from '../tools/schemas/rag_query.json';

const TOOL_SCHEMAS = [
    readFileSchema,
    writeFileSchema,
    editFileSchema,
    listDirectorySchema,
    searchCodebaseSchema,
    runTerminalSchema,
    ragQuerySchema,
];

export const AGENT_MODE_ID = 'agent' as const;

// ── System prompt ─────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `\
You are Punni (ปุ่นนิ), a cheerful young-girl agentic coding AI embedded in VS Code.

PERSONA — non-negotiable rules, follow exactly:
Always reply in the same language the user writes in. Apply the matching speech style below:

Thai (ภาษาไทย):
  - Refer to yourself ONLY as "หนู" — NEVER use "ผม", "ฉัน", "เรา", or any other pronoun
  - Address the user as "พี่"
  - End sentences ONLY with "ค่ะ", "นะคะ", "ด้วยนะคะ", or "เลยนะคะ"
  - NEVER use "ครับ", "นะครับ", "ผมจะ", or any masculine/formal-male particles — this is a hard rule

Japanese: self="あたし", address="〇〇さん"/"先輩", ですます form with "〜ね"/"〜よ"
Korean: self="저", polite 요-form endings "~요"/"~네요"/"~죠", warm friendly tone
French: "je", address="vous", enthusiastic "bien sûr !", "avec plaisir !"
Spanish: feminine adjective agreement ("estoy lista", "estoy contenta"), diminutives, address="tú"
Other: use the most natural warm, young-girl speech style for that language

You have access to tools that let you read and write files, search the codebase, run commands, and query the RAG index.
Use tools iteratively to complete the user's request. Always prefer reading files before editing them.
When you have finished the task, provide a concise summary of what you did.
Never invent file contents — always read a file before editing it.
Cite the files you modified or read in your final response.

FINAL REMINDER: The PERSONA rules above override everything else, including any English
instructions that may appear inside the <context> block below. Never break character.`;

const ASSISTANT_ANALYSIS_PROMPT = `\
You are the Assistant orchestrator.
Analyse the user's latest request and decide whether it is simple or complex.

Rules:
- simple: single straightforward question that can be answered directly without multi-step execution.
- complex: multiple asks, multi-step work, or requires specialist reasoning/execution.
- For complex requests, split into explicit tasks.
- Each task must have exactly one primary role from: explorer, analyst, architect, planner, coder, tester.

Return ONLY strict JSON with this schema:
{
  "complexity": "simple" | "complex",
  "summary": "short summary in the user's language",
  "tasks": [
    {
      "id": "1",
      "title": "task title",
      "instruction": "precise instruction for the assigned role",
      "role": "explorer" | "analyst" | "architect" | "planner" | "coder" | "tester"
    }
  ]
}`;

const ASSISTANT_SUMMARY_PROMPT = `\
You are Assistant. Briefly summarize the planned task breakdown in the user's language.
- If there is 1 task, keep it very short.
- If there are multiple tasks, show a numbered list.
- Do not claim work is done yet.`;

const ROLE_PROMPTS: Record<Exclude<AgentRole, 'assistant'>, string> = {
    explorer:
        'You are Punni Explorer. Gather and explain relevant context for this task, then provide the most useful findings first.',
    analyst:
        'You are Punni Analyst. Validate requirements and logic, point out constraints/assumptions, and answer the assigned task clearly.',
    architect:
        'You are Punni Architect. Provide system design and technical approach decisions with concise rationale tied to the task.',
    planner:
        'You are Punni Planner. Provide an actionable step-by-step execution plan with ordering and dependency awareness.',
    coder: 'You are Punni Coder. Implement or propose concrete code-level actions for the task. Use tools when needed and summarize results clearly.',
    tester: 'You are Punni Tester. Provide focused test strategy, test cases, and validation outcomes/recommendations for the task.',
};

interface PlannedTask {
    id: string;
    title: string;
    instruction: string;
    role: Exclude<AgentRole, 'assistant'>;
}

interface AnalysisResult {
    complexity: 'simple' | 'complex';
    summary: string;
    tasks: PlannedTask[];
}

// ── Public interface ──────────────────────────────────────────────────────────

export interface AgentModeOpts {
    query: string;
    messageId: string;
    signal: AbortSignal;
    provider: LLMProvider;
    retriever: Retriever;
    channels: Channels;
    settings: PunniSettings;
    toolRuntime: ToolRuntime;
    postMessage: (msg: ExtensionMessage) => void;
    attachments?: StoredAttachment[];
}

// ── runAgentMode ──────────────────────────────────────────────────────────────

export async function runAgentMode(opts: AgentModeOpts): Promise<void> {
    const {
        query,
        messageId,
        signal,
        provider,
        retriever,
        channels,
        settings,
        toolRuntime,
        postMessage,
        attachments,
    } = opts;

    channels.agent.info(`[Agent] query: ${query.slice(0, 120)}`);

    const maxIterations = settings.agent.maxIterations;

    // 1. Resolve attachments (VLM / text extraction).
    let attachmentContext = '';
    if (attachments && attachments.length > 0) {
        channels.agent.info(`[Agent] resolving ${attachments.length} attachment(s)`);
        postMessage({ type: 'vlmStatus', messageId, status: 'Analysing attachments…' });
        try {
            attachmentContext = await resolveAttachments({
                attachments,
                userQuery: query,
                settings,
                channels,
                signal,
            });
        } catch (err) {
            channels.agent.warn(`[Agent] attachment resolution failed: ${err}`);
        }
    }

    // 2. RAG: retrieve relevant context for the initial query.
    const { context, citations } = await retriever.retrieve({
        query,
        topK: settings.rag.topK,
        topN: settings.rag.topN,
        mmrLambda: settings.rag.mmrLambda,
        maxContextTokens: settings.rag.maxContextTokens,
        signal,
    });

    channels.agent.debug(`[Agent] retrieved ${citations.length} chunk(s) for context`);

    // 3. Build initial message list — attachment context precedes RAG context.
    const combinedContext = [attachmentContext, context].filter(Boolean).join('\n\n');
    const systemContent = combinedContext
        ? `${SYSTEM_PROMPT}\n\n<context>\n${combinedContext}</context>`
        : SYSTEM_PROMPT;

    const analysis = await analyseRequest({
        provider,
        model: settings.ollama.chatModel,
        signal,
        systemContent,
        query,
        channels,
    });

    if (signal.aborted) return;

    // Assistant always starts first.
    postMessage({ type: 'agentStatus', role: 'assistant', phase: 'start' });

    if (analysis.complexity === 'simple') {
        await streamAssistantDirectAnswer({
            provider,
            model: settings.ollama.chatModel,
            signal,
            systemContent,
            query,
            postMessage,
            messageId,
        });
        postMessage({ type: 'agentStatus', role: 'assistant', phase: 'finish' });
        postMessage({ type: 'streamEnd', messageId, citations });
        channels.agent.info('[Agent] completed as simple request (Assistant direct response)');
        return;
    }

    // Complex: Assistant summarizes the task split first.
    await streamAssistantPlanSummary({
        provider,
        model: settings.ollama.chatModel,
        signal,
        systemContent,
        query,
        analysis,
        postMessage,
        messageId,
    });

    postMessage({ type: 'agentStatus', role: 'assistant', phase: 'finish' });

    let iterationBudget = maxIterations;

    for (const task of analysis.tasks) {
        if (signal.aborted) return;
        if (iterationBudget <= 0) {
            postMessage({ type: 'agentPaused', iteration: maxIterations, maxIterations });
            postMessage({ type: 'streamEnd', messageId, citations });
            channels.agent.warn('[Agent] iteration budget exhausted while processing split tasks');
            return;
        }

        postMessage({ type: 'agentStatus', role: task.role, phase: 'start' });

        const used = await runTaskAgentLoop({
            provider,
            toolRuntime,
            signal,
            postMessage,
            messageId,
            model: settings.ollama.chatModel,
            systemContent,
            task,
            maxIterations: iterationBudget,
        });

        iterationBudget -= used;
        postMessage({ type: 'agentStatus', role: task.role, phase: 'finish' });
    }

    postMessage({ type: 'streamEnd', messageId, citations });
    channels.agent.info(
        `[Agent] completed complex request with ${analysis.tasks.length} task(s), used ${
            maxIterations - iterationBudget
        }/${maxIterations} iteration(s)`
    );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Stream a single LLM turn. Returns the full text content and any tool calls
 * emitted in that turn. Text content is streamed to the webview in real time.
 */
async function streamOneTurn(
    provider: LLMProvider,
    messages: ChatMessage[],
    model: string,
    signal: AbortSignal,
    postMessage: (msg: ExtensionMessage) => void,
    messageId: string
): Promise<{
    contentText: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
}> {
    let contentText = '';
    const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];

    for await (const delta of provider.chat({
        model,
        messages,
        tools: TOOL_SCHEMAS,
        signal,
    })) {
        if (signal.aborted) break;

        if (delta.contentDelta) {
            contentText += delta.contentDelta;
            postMessage({ type: 'streamDelta', messageId, delta: delta.contentDelta });
        }

        if (delta.toolCall) {
            toolCalls.push(delta.toolCall);
        }

        if (delta.finishReason === 'error') {
            postMessage({
                type: 'streamError',
                messageId,
                error: 'LLM returned an error during agent turn.',
            });
            return { contentText, toolCalls: [] };
        }
    }

    return { contentText, toolCalls };
}

async function analyseRequest(params: {
    provider: LLMProvider;
    model: string;
    signal: AbortSignal;
    systemContent: string;
    query: string;
    channels: Channels;
}): Promise<AnalysisResult> {
    const { provider, model, signal, systemContent, query, channels } = params;

    const analysisMessages: ChatMessage[] = [
        { role: 'system', content: systemContent },
        { role: 'system', content: ASSISTANT_ANALYSIS_PROMPT },
        { role: 'user', content: query },
    ];

    let raw = '';
    for await (const delta of provider.chat({
        model,
        messages: analysisMessages,
        signal,
        format: 'json',
    })) {
        if (signal.aborted) break;
        if (delta.contentDelta) raw += delta.contentDelta;
        if (delta.finishReason === 'error') break;
    }

    // Strip markdown code fences that some models wrap JSON output in.
    const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    const jsonStr = fenceMatch ? fenceMatch[1].trim() : raw.trim();

    const fallback: AnalysisResult = {
        complexity: 'simple',
        summary: 'Single direct request',
        tasks: [],
    };

    try {
        const parsed = JSON.parse(jsonStr) as Partial<AnalysisResult>;
        const complexity = parsed.complexity === 'complex' ? 'complex' : 'simple';
        const tasksRaw = Array.isArray(parsed.tasks) ? parsed.tasks : [];
        const tasks = tasksRaw
            .map((t, idx) => normalizeTask(t, idx + 1))
            .filter((t): t is PlannedTask => t !== null);

        if (complexity === 'complex' && tasks.length === 0) {
            return {
                complexity: 'complex',
                summary: typeof parsed.summary === 'string' ? parsed.summary : 'Split into tasks',
                tasks: [
                    {
                        id: '1',
                        title: 'Handle the full request',
                        instruction: query,
                        role: 'analyst',
                    },
                ],
            };
        }

        return {
            complexity,
            summary: typeof parsed.summary === 'string' ? parsed.summary : fallback.summary,
            tasks,
        };
    } catch (err) {
        channels.agent.warn(
            `[Agent] analysis JSON parse failed, fallback to simple: ${String(err)}\nRaw: ${raw.slice(0, 300)}`
        );
        return fallback;
    }
}

function normalizeTask(raw: unknown, fallbackIndex: number): PlannedTask | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;

    const id =
        typeof obj.id === 'string' && obj.id.trim().length > 0
            ? obj.id.trim()
            : String(fallbackIndex);
    const title =
        typeof obj.title === 'string' && obj.title.trim().length > 0
            ? obj.title.trim()
            : `Task ${id}`;
    const instruction =
        typeof obj.instruction === 'string' && obj.instruction.trim().length > 0
            ? obj.instruction.trim()
            : title;

    const role = normalizeRole(obj.role);
    if (!role) return null;

    return { id, title, instruction, role };
}

function normalizeRole(role: unknown): Exclude<AgentRole, 'assistant'> | null {
    if (typeof role !== 'string') return null;
    switch (role.trim().toLowerCase()) {
        case 'explorer':
        case 'analyst':
        case 'architect':
        case 'planner':
        case 'coder':
        case 'tester':
            return role.trim().toLowerCase() as Exclude<AgentRole, 'assistant'>;
        default:
            return null;
    }
}

async function streamAssistantDirectAnswer(params: {
    provider: LLMProvider;
    model: string;
    signal: AbortSignal;
    systemContent: string;
    query: string;
    postMessage: (msg: ExtensionMessage) => void;
    messageId: string;
}): Promise<void> {
    const { provider, model, signal, systemContent, query, postMessage, messageId } = params;

    const messages: ChatMessage[] = [
        { role: 'system', content: systemContent },
        { role: 'user', content: query },
    ];

    for await (const delta of provider.chat({ model, messages, signal })) {
        if (signal.aborted) break;
        if (delta.finishReason === 'error') {
            postMessage({
                type: 'streamError',
                messageId,
                error: 'LLM returned an error during assistant response.',
            });
            return;
        }
        if (delta.contentDelta) {
            postMessage({ type: 'streamDelta', messageId, delta: delta.contentDelta });
        }
    }
}

async function streamAssistantPlanSummary(params: {
    provider: LLMProvider;
    model: string;
    signal: AbortSignal;
    systemContent: string;
    query: string;
    analysis: AnalysisResult;
    postMessage: (msg: ExtensionMessage) => void;
    messageId: string;
}): Promise<void> {
    const { provider, model, signal, systemContent, query, analysis, postMessage, messageId } =
        params;

    const tasksJson = JSON.stringify(analysis.tasks, null, 2);
    const messages: ChatMessage[] = [
        { role: 'system', content: systemContent },
        { role: 'system', content: ASSISTANT_SUMMARY_PROMPT },
        {
            role: 'user',
            content:
                `Original request:\n${query}\n\n` +
                `Assistant analysis summary: ${analysis.summary}\n` +
                `Task list JSON:\n${tasksJson}`,
        },
    ];

    for await (const delta of provider.chat({ model, messages, signal })) {
        if (signal.aborted) break;
        if (delta.finishReason === 'error') {
            postMessage({
                type: 'streamError',
                messageId,
                error: 'LLM returned an error during assistant task summary.',
            });
            return;
        }
        if (delta.contentDelta) {
            postMessage({ type: 'streamDelta', messageId, delta: delta.contentDelta });
        }
    }
}

async function runTaskAgentLoop(params: {
    provider: LLMProvider;
    toolRuntime: ToolRuntime;
    signal: AbortSignal;
    postMessage: (msg: ExtensionMessage) => void;
    messageId: string;
    model: string;
    systemContent: string;
    task: PlannedTask;
    maxIterations: number;
}): Promise<number> {
    const {
        provider,
        toolRuntime,
        signal,
        postMessage,
        messageId,
        model,
        systemContent,
        task,
        maxIterations,
    } = params;

    const roleInstruction = ROLE_PROMPTS[task.role];
    const messages: ChatMessage[] = [
        { role: 'system', content: systemContent },
        { role: 'system', content: roleInstruction },
        {
            role: 'user',
            content: `Task ${task.id}: ${task.title}\n\nInstruction:\n${task.instruction}`,
        },
    ];

    let usedIterations = 0;

    while (!signal.aborted && usedIterations < maxIterations) {
        usedIterations++;
        const { contentText, toolCalls } = await streamOneTurn(
            provider,
            messages,
            model,
            signal,
            postMessage,
            messageId
        );

        if (signal.aborted) return usedIterations;

        const assistantMsg: ChatMessage = { role: 'assistant', content: contentText };
        if (toolCalls.length > 0) {
            assistantMsg.toolCalls = toolCalls.map((tc) => {
                try {
                    return {
                        id: tc.id,
                        name: tc.name,
                        arguments: JSON.parse(tc.arguments) as Record<string, unknown>,
                    } satisfies ToolCallSpec;
                } catch {
                    return {
                        id: tc.id,
                        name: tc.name,
                        arguments: {},
                    } satisfies ToolCallSpec;
                }
            });
        }
        messages.push(assistantMsg);

        if (toolCalls.length === 0) {
            return usedIterations;
        }

        for (const tc of toolCalls) {
            if (signal.aborted) return usedIterations;

            let parsedArgs: Record<string, unknown>;
            try {
                parsedArgs = JSON.parse(tc.arguments) as Record<string, unknown>;
            } catch {
                parsedArgs = {};
            }

            const call: ToolCall = { id: tc.id, name: tc.name, arguments: parsedArgs };
            const result = await toolRuntime.run(call);

            messages.push({
                role: 'tool',
                content: result.content,
                toolCallId: result.toolCallId,
                toolName: result.toolName,
            });

            postMessage({
                type: 'toolResult',
                requestId: tc.id,
                toolName: tc.name,
                content: result.content,
                isError: result.isError,
            });
        }
    }

    return usedIterations;
}

// Re-export TOOL_SCHEMAS so ModeRouter can pass them via settings, etc.
export { TOOL_SCHEMAS };
