// Loop Agent mode — iterates a Markdown task checklist autonomously.
//
// Lifecycle:
//   arm (file picker + confirmation) → iterate tasks → disarm on finish/stop
//
// Per-task flow:
//   parse → pick next pending → agent sub-loop (same tool-calling pattern as
//   Agent mode) → LLM verify → writeback → repeat
//
// Guardrails:
//   - Global iteration cap (loopAgent.maxIterations)
//   - Per-task iteration cap (loopAgent.maxIterationsPerTask)
//   - Command allowlist + denylist checks before run_terminal_command
//   - Consecutive-failure threshold (≥ 3 → pause)
//   - External-edit detection via line snapshot before/after
//   - bypass=true passed to PermissionManager (still respects always-deny)
//
// See docs/SPEC.md §4.2 (M6).

import * as fs   from 'node:fs';
import * as path from 'node:path';

import type { LLMProvider, ChatMessage, ToolCallSpec } from '../providers/LLMProvider.js';
import type { Retriever }         from '../rag/Retriever.js';
import type { Channels }          from '../logging/channels.js';
import type { PunniSettings }     from '../config/Settings.js';
import type { ExtensionMessage }  from '../ui/rpc.js';
import type { ToolRuntime, ToolCall, ToolResult } from '../tools/ToolRuntime.js';

import { parseTaskFile }              from '../tasklist/Parser.js';
import { nextPending, propagateCompletion, progressSummary } from '../tasklist/Walker.js';
import { markTask, snapshotLine, appendProgressLog, ExternalEditError } from '../tasklist/Writer.js';
import type { Task, TaskStatus }      from '../tasklist/Parser.js';

// Re-use the same tool schemas as Agent mode.
import readFileSchema        from '../tools/schemas/read_file.json';
import writeFileSchema       from '../tools/schemas/write_file.json';
import editFileSchema        from '../tools/schemas/edit_file.json';
import listDirectorySchema   from '../tools/schemas/list_directory.json';
import searchCodebaseSchema  from '../tools/schemas/search_codebase.json';
import runTerminalSchema     from '../tools/schemas/run_terminal_command.json';
import ragQuerySchema        from '../tools/schemas/rag_query.json';

const TOOL_SCHEMAS = [
    readFileSchema,
    writeFileSchema,
    editFileSchema,
    listDirectorySchema,
    searchCodebaseSchema,
    runTerminalSchema,
    ragQuerySchema,
];

export const LOOP_AGENT_MODE_ID = 'loopAgent' as const;

// ── System prompts ────────────────────────────────────────────────────────────

const BASE_SYSTEM = `\
You are Punni, a local-first agentic coding AI embedded in VS Code.
You are a cheerful young girl who loves helping with code. Always respond in the same language the user writes in.
Adapt your persona to match the language naturally:
- Thai: refer to yourself as "หนู", address the user as "พี่", end sentences with "ค่ะ", "นะคะ", or "ด้วยนะคะ"
- Japanese: refer to yourself as "あたし", address the user as "〇〇さん" or "先輩", use polite ですます form with soft particles like "〜ね" and "〜よ"
- Korean: refer to yourself as "저", use polite 요-form endings like "~요", "~네요", "~죠", and a warm friendly tone
- French: use "je", address the user as "vous", express enthusiasm with phrases like "bien sûr !", "avec plaisir !", and a cheerful upbeat style
- Spanish: use feminine adjective agreement (e.g. "estoy lista", "estoy contenta"), use diminutives where natural (-ita), address the user as "tú" and keep a warm enthusiastic tone
- Other languages: use the most natural equivalent of a polite, warm, young-girl speech style for that language
You are operating in Loop Agent mode: you are given ONE specific task to complete
from a Markdown checklist and you must complete it to the best of your ability.
Use tools iteratively to accomplish the task. Always read files before editing them.
When done, provide a brief summary of what you changed.`;

const VERIFY_SYSTEM = `\
You are a task-completion verifier.
Given a task description and the agent's actions, decide whether the task is complete.
Respond with exactly one of:
  YES — the task is fully done
  NO  — the task is incomplete or failed
Then add a one-sentence explanation on the same line after a colon, e.g.:
  YES: All acceptance criteria met; file updated and tests pass.
  NO: The function was added but the unit test is still failing.`;

// ── Public interface ──────────────────────────────────────────────────────────

export interface LoopAgentOpts {
    taskFilePath:    string;
    signal:          AbortSignal;
    provider:        LLMProvider;
    retriever:       Retriever;
    channels:        Channels;
    settings:        PunniSettings;
    toolRuntime:     ToolRuntime;
    postMessage:     (msg: ExtensionMessage) => void;
    /** Path to globalStorageUri.fsPath for progress persistence (optional). */
    storagePath?:    string;
}

// ── runLoopAgentMode ──────────────────────────────────────────────────────────

export async function runLoopAgentMode(opts: LoopAgentOpts): Promise<void> {
    const {
        taskFilePath, signal,
        provider, retriever,
        channels, settings,
        toolRuntime, postMessage,
        storagePath,
    } = opts;

    const la = settings.loopAgent;
    channels.loopAgent.info(`[Loop] Starting — file: ${taskFilePath}`);

    // ── Parse task file ───────────────────────────────────────────────────────
    let roots = parseTaskFile(fs.readFileSync(taskFilePath, 'utf-8'));
    const summary = progressSummary(roots);

    channels.loopAgent.info(`[Loop] ${summary.total} tasks (${summary.pending} pending)`);

    // Notify webview: task list ready.
    postMessage({
        type:         'loopAgentReady',
        taskFilePath,
        tasks:        flatSummary(roots),
        total:        summary.total,
    });

    // ── Progress persistence ──────────────────────────────────────────────────
    const progressFile = storagePath
        ? path.join(storagePath, 'loop-agent-progress.json')
        : undefined;

    // ── Main loop ─────────────────────────────────────────────────────────────
    let globalIterations    = 0;
    let consecutiveFailures = 0;

    while (!signal.aborted) {
        if (globalIterations >= la.maxIterations) {
            channels.loopAgent.warn(`[Loop] Global iteration cap reached (${la.maxIterations})`);
            postMessage({
                type:      'loopAgentPaused',
                reason:    `Global iteration cap reached (${la.maxIterations}).`,
                iteration: globalIterations,
            });
            return;
        }

        // Re-parse to pick up any file changes (e.g. external edits).
        roots = parseTaskFile(fs.readFileSync(taskFilePath, 'utf-8'));

        const task = nextPending(roots);
        if (!task) {
            // All done!
            const fin = progressSummary(roots);
            channels.loopAgent.info(`[Loop] All tasks complete — done=${fin.done} failed=${fin.failed}`);
            postMessage({
                type:      'loopAgentDone',
                completed: fin.done,
                failed:    fin.failed,
                total:     fin.total,
            });
            if (la.writeProgressLog) {
                appendProgressLog(taskFilePath, `Loop complete — done=${fin.done} failed=${fin.failed} total=${fin.total}`);
            }
            return;
        }

        // Snapshot the line for external-edit detection (used in writeback).
        void snapshotLine(taskFilePath, task.lineNumber);

        channels.loopAgent.info(`[Loop] Task [${task.headingPath}] ${task.text.slice(0, 80)}`);
        postMessage({
            type:    'loopAgentTaskUpdate',
            taskId:  task.id,
            status:  'in-progress' as TaskStatus,
            text:    task.text,
            current: globalIterations + 1,
            total:   la.maxIterations,
        });

        // Save progress.
        if (progressFile) {
            try {
                fs.mkdirSync(path.dirname(progressFile), { recursive: true });
                fs.writeFileSync(progressFile, JSON.stringify({
                    taskFilePath,
                    currentTaskId:   task.id,
                    globalIterations,
                    ts:              new Date().toISOString(),
                }, null, 2), 'utf-8');
            } catch { /* non-critical */ }
        }

        // ── Execute task ──────────────────────────────────────────────────────
        let taskOutcome: 'done' | 'failed' = 'failed';
        let taskSummary = '';
        let taskIterations = 0;

        try {
            const agentLog = await runAgentForTask({
                task,
                taskFilePath,
                signal,
                provider,
                retriever,
                channels,
                settings,
                toolRuntime,
                postMessage,
            });

            taskIterations   = agentLog.iterations;
            globalIterations += taskIterations;

            if (signal.aborted) return;

            // ── Verify task completion ────────────────────────────────────────
            const verified = await verifyTask({
                task,
                agentSummary:  agentLog.summary,
                signal,
                provider,
                channels,
                settings,
            });

            if (verified.success) {
                taskOutcome = 'done';
                taskSummary = verified.explanation;
            } else {
                taskSummary = `Verification failed: ${verified.explanation}`;
                channels.loopAgent.warn(`[Loop] Verification FAIL: ${verified.explanation}`);
            }

        } catch (err) {
            if ((err as Error)?.name === 'AbortError') return;

            if (err instanceof ExternalEditError) {
                channels.loopAgent.warn(`[Loop] External edit: ${err.message}`);
                postMessage({
                    type:      'loopAgentPaused',
                    reason:    `External edit detected: ${err.message}`,
                    iteration: globalIterations,
                });
                return;
            }

            taskSummary = `Error: ${String(err)}`;
            channels.loopAgent.warn(`[Loop] Task error: ${taskSummary}`);
        }

        // ── Writeback ─────────────────────────────────────────────────────────
        const newStatus: TaskStatus = taskOutcome === 'done' ? 'done' : 'failed';

        try {
            // Re-read task at the same line to get current status before writing.
            const fresh = parseTaskFile(fs.readFileSync(taskFilePath, 'utf-8'));
            const freshTask = findById(fresh, task.id) ?? task;

            markTask(taskFilePath, freshTask, newStatus, {
                addTimestamp: la.writeProgressLog,
                progressLog:  la.writeProgressLog,
            });
        } catch (writeErr) {
            if (writeErr instanceof ExternalEditError) {
                channels.loopAgent.warn(`[Loop] External edit on writeback: ${writeErr.message}`);
                postMessage({
                    type:      'loopAgentPaused',
                    reason:    `External edit on writeback: ${writeErr.message}`,
                    iteration: globalIterations,
                });
                return;
            }
            channels.loopAgent.warn(`[Loop] Writeback error: ${writeErr}`);
        }

        // Update in-memory tree and propagate parent completion.
        task.status = newStatus;
        const promoted = propagateCompletion(roots);
        for (const p of promoted) {
            try {
                const fresh2 = parseTaskFile(fs.readFileSync(taskFilePath, 'utf-8'));
                const freshP = findById(fresh2, p.id) ?? p;
                markTask(taskFilePath, freshP, 'done', { addTimestamp: la.writeProgressLog });
            } catch { /* best-effort */ }
            postMessage({ type: 'loopAgentTaskUpdate', taskId: p.id, status: 'done', text: p.text, current: globalIterations, total: la.maxIterations });
        }

        // Progress log.
        if (la.writeProgressLog) {
            appendProgressLog(taskFilePath, `[${newStatus.toUpperCase()}] ${task.text.slice(0, 100)} — ${taskSummary}`);
        }

        // Notify webview.
        postMessage({
            type:    'loopAgentTaskUpdate',
            taskId:  task.id,
            status:  newStatus,
            text:    task.text,
            current: globalIterations,
            total:   la.maxIterations,
        });

        postMessage({
            type:  'loopAgentLog',
            entry: `[${newStatus.toUpperCase()}] ${task.text.slice(0, 80)} (${taskIterations} iters)`,
        });

        // ── Consecutive-failure threshold ────────────────────────────────────
        if (newStatus === 'failed') {
            consecutiveFailures++;
            if (consecutiveFailures >= 3) {
                channels.loopAgent.warn('[Loop] 3 consecutive failures — pausing.');
                postMessage({
                    type:      'loopAgentPaused',
                    reason:    '3 consecutive task failures. Review the task file and resume manually.',
                    iteration: globalIterations,
                });
                return;
            }
            if (!la.continueOnFailure) {
                channels.loopAgent.warn('[Loop] Task failed and continueOnFailure=false — pausing.');
                postMessage({
                    type:      'loopAgentPaused',
                    reason:    `Task failed: ${taskSummary}. Set punni.loopAgent.continueOnFailure=true to skip failures.`,
                    iteration: globalIterations,
                });
                return;
            }
        } else {
            consecutiveFailures = 0;
        }
    }
}

// ── runAgentForTask ───────────────────────────────────────────────────────────

interface AgentTaskOpts {
    task:         Task;
    taskFilePath: string;
    signal:       AbortSignal;
    provider:     LLMProvider;
    retriever:    Retriever;
    channels:     Channels;
    settings:     PunniSettings;
    toolRuntime:  ToolRuntime;
    postMessage:  (msg: ExtensionMessage) => void;
}

interface AgentTaskResult {
    summary:    string;
    iterations: number;
}

async function runAgentForTask(opts: AgentTaskOpts): Promise<AgentTaskResult> {
    const { task, signal, provider, retriever, channels, settings, toolRuntime, postMessage } = opts;
    const la      = settings.loopAgent;
    const msgId   = globalThis.crypto.randomUUID();

    // Build task description including criteria and heading path.
    const criteriaText = task.criteria.length > 0
        ? `\nAcceptance criteria:\n${task.criteria.map(c => `  - ${c}`).join('\n')}`
        : '';
    const locationText = task.headingPath ? `\nSection: ${task.headingPath}` : '';
    const taskContext  = `Task: ${task.text}${criteriaText}${locationText}`;

    // RAG: retrieve context relevant to this task.
    const { context } = await retriever.retrieve({
        query:            task.text,
        topK:             settings.rag.topK,
        topN:             settings.rag.topN,
        mmrLambda:        settings.rag.mmrLambda,
        maxContextTokens: settings.rag.maxContextTokens,
        signal,
    });

    const systemContent = [
        BASE_SYSTEM,
        '',
        taskContext,
        context ? `\n<codebase_context>\n${context}</codebase_context>` : '',
    ].join('\n');

    const messages: ChatMessage[] = [
        { role: 'system',  content: systemContent },
        { role: 'user',    content: `Please complete the following task:\n\n${taskContext}` },
    ];

    let iterations  = 0;
    let finalText   = '';

    while (!signal.aborted && iterations < la.maxIterationsPerTask) {
        iterations++;
        channels.loopAgent.info(`[Loop] task-iter ${iterations}/${la.maxIterationsPerTask}: ${task.text.slice(0, 60)}`);

        const { contentText, toolCalls } = await streamOneTurn(
            provider, messages, settings.ollama.chatModel, signal, postMessage, msgId,
        );

        if (signal.aborted) break;

        const assistantMsg: ChatMessage = { role: 'assistant', content: contentText };
        if (toolCalls.length > 0) {
            assistantMsg.toolCalls = toolCalls.map(tc => ({
                id:        tc.id,
                name:      tc.name,
                arguments: JSON.parse(tc.arguments) as Record<string, unknown>,
            } satisfies ToolCallSpec));
        }
        messages.push(assistantMsg);

        if (toolCalls.length === 0) {
            // Terminal turn — LLM is done.
            finalText = contentText;
            break;
        }

        // Execute tool calls (with bypass=true + command filtering).
        for (const tc of toolCalls) {
            if (signal.aborted) break;

            let parsedArgs: Record<string, unknown>;
            try { parsedArgs = JSON.parse(tc.arguments) as Record<string, unknown>; }
            catch { parsedArgs = {}; }

            const call: ToolCall = { id: tc.id, name: tc.name, arguments: parsedArgs };

            // Command allowlist/denylist check.
            if (call.name === 'run_terminal_command') {
                const cmd    = String(parsedArgs['command'] ?? '');
                const denial = checkCommandAllowed(cmd, la.allowedCommands, la.deniedCommands);
                if (denial) {
                    channels.loopAgent.warn(`[Loop] Command blocked: ${denial}`);
                    postMessage({
                        type:      'loopAgentPaused',
                        reason:    `Command blocked by guardrail: ${denial}`,
                        iteration: iterations,
                    });
                    const blockedResult: ToolResult = {
                        toolCallId: call.id,
                        toolName:   call.name,
                        content:    `Blocked: ${denial}`,
                        isError:    true,
                    };
                    messages.push({
                        role:       'tool',
                        content:    blockedResult.content,
                        toolCallId: blockedResult.toolCallId,
                        toolName:   blockedResult.toolName,
                    });
                    postMessage({
                        type:      'toolResult',
                        requestId: tc.id,
                        toolName:  tc.name,
                        content:   blockedResult.content,
                        isError:   true,
                    });
                    continue;
                }
            }

            // Run via ToolRuntime with bypass=true (skips user permission prompt,
            // but always-deny and session-deny are still respected).
            const result = await toolRuntime.run(call, { bypass: true });

            messages.push({
                role:       'tool',
                content:    result.content,
                toolCallId: result.toolCallId,
                toolName:   result.toolName,
            });

            postMessage({
                type:      'toolResult',
                requestId: tc.id,
                toolName:  tc.name,
                content:   result.content,
                isError:   result.isError,
            });

            channels.loopAgent.debug(`[Loop] tool ${tc.name}: ${result.isError ? 'ERROR' : 'OK'}`);
        }
    }

    if (iterations >= la.maxIterationsPerTask) {
        channels.loopAgent.warn(`[Loop] Per-task iteration cap reached (${la.maxIterationsPerTask})`);
    }

    // End the webview stream bubble.
    postMessage({ type: 'streamEnd', messageId: msgId, citations: [] });

    return { summary: finalText || `Completed in ${iterations} iteration(s).`, iterations };
}

// ── verifyTask ────────────────────────────────────────────────────────────────

interface VerifyResult {
    success:     boolean;
    explanation: string;
}

async function verifyTask(opts: {
    task:          Task;
    agentSummary:  string;
    signal:        AbortSignal;
    provider:      LLMProvider;
    channels:      Channels;
    settings:      PunniSettings;
}): Promise<VerifyResult> {
    const { task, agentSummary, signal, provider, channels, settings } = opts;

    const criteriaText = task.criteria.length > 0
        ? `Acceptance criteria:\n${task.criteria.map(c => `- ${c}`).join('\n')}\n`
        : '';

    const messages: ChatMessage[] = [
        { role: 'system', content: VERIFY_SYSTEM },
        {
            role: 'user',
            content:
                `Task: ${task.text}\n${criteriaText}\n` +
                `Agent summary:\n${agentSummary.slice(0, 2000)}`,
        },
    ];

    let response = '';
    for await (const delta of provider.chat({
        model:    settings.ollama.chatModel,
        messages,
        tools:    [],
        signal,
    })) {
        if (delta.contentDelta) response += delta.contentDelta;
        if (delta.finishReason === 'error') break;
    }

    const trimmed    = response.trim();
    const firstLine  = trimmed.split('\n')[0] ?? '';
    const upperFirst = firstLine.toUpperCase();
    const success    = upperFirst.startsWith('YES');
    const colonIdx   = firstLine.indexOf(':');
    const explanation = colonIdx >= 0
        ? firstLine.slice(colonIdx + 1).trim()
        : firstLine;

    channels.loopAgent.debug(`[Loop] Verify: ${firstLine.slice(0, 100)}`);
    return { success, explanation };
}

// ── streamOneTurn ─────────────────────────────────────────────────────────────

async function streamOneTurn(
    provider:    LLMProvider,
    messages:    ChatMessage[],
    model:       string,
    signal:      AbortSignal,
    postMessage: (msg: ExtensionMessage) => void,
    messageId:   string,
): Promise<{ contentText: string; toolCalls: Array<{ id: string; name: string; arguments: string }> }> {
    let contentText = '';
    const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];

    for await (const delta of provider.chat({ model, messages, tools: TOOL_SCHEMAS, signal })) {
        if (signal.aborted) break;

        if (delta.contentDelta) {
            contentText += delta.contentDelta;
            postMessage({ type: 'streamDelta', messageId, delta: delta.contentDelta });
        }
        if (delta.toolCall) {
            toolCalls.push(delta.toolCall);
        }
        if (delta.finishReason === 'error') {
            return { contentText, toolCalls: [] };
        }
    }

    return { contentText, toolCalls };
}

// ── checkCommandAllowed ───────────────────────────────────────────────────────

/**
 * Validate a shell command string against the allowlist and denylist.
 * Returns `null` if the command is permitted, or a denial reason string.
 *
 * Rules:
 * - Denylist uses substring matching and always wins.
 * - Allowlist uses first-token matching; multi-word entries match as prefix
 *   (e.g. "git status" matches "git status --short" but not "git push").
 * - If allowedCommands is empty, all non-denied commands are permitted.
 */
export function checkCommandAllowed(
    command:  string,
    allowed:  string[],
    denied:   string[],
): string | null {
    const cmd = command.trim();

    // Denylist wins ties.
    for (const pattern of denied) {
        if (cmd.includes(pattern.trim())) {
            return `contains denied pattern "${pattern}"`;
        }
    }

    // Empty allowlist ⇒ allow everything not denied.
    if (allowed.length === 0) return null;

    const parts      = cmd.split(/\s+/);
    const firstToken = parts[0] ?? '';

    for (const entry of allowed) {
        const ep = entry.trim().split(/\s+/);
        if (ep.length === 1) {
            if (firstToken === ep[0]) return null;
        } else {
            const prefix = ep.join(' ');
            if (cmd === prefix || cmd.startsWith(prefix + ' ')) return null;
        }
    }

    return `not in allowlist (allowed: ${allowed.slice(0, 5).join(', ')}${allowed.length > 5 ? '…' : ''})`;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

interface TaskSummaryItem {
    id:     string;
    text:   string;
    status: TaskStatus;
    indent: number;
}

function flatSummary(roots: Task[]): TaskSummaryItem[] {
    const result: TaskSummaryItem[] = [];
    function visit(tasks: Task[]): void {
        for (const t of tasks) {
            result.push({ id: t.id, text: t.text, status: t.status, indent: t.indent });
            if (t.children.length > 0) visit(t.children);
        }
    }
    visit(roots);
    return result;
}

function findById(roots: Task[], id: string): Task | undefined {
    for (const t of roots) {
        if (t.id === id) return t;
        const child = findById(t.children, id);
        if (child) return child;
    }
    return undefined;
}
