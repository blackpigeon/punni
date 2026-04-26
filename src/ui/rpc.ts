// Typed postMessage bridge between the extension host and the chat webview.
// Webview sends WebviewMessage; extension sends ExtensionMessage.
// Keep this file free of VS Code / Node imports so it can be included in both contexts.

export type PunniMode = 'ask' | 'agent' | 'plan' | 'loopAgent';

export type AgentRole =
    | 'assistant'
    | 'explorer'
    | 'analyst'
    | 'architect'
    | 'planner'
    | 'coder'
    | 'tester';

// ── Session types ─────────────────────────────────────────────────────────────

export interface SessionMessage {
    role: 'user' | 'assistant' | 'error';
    content: string;
    timestamp: number;
}

export interface SessionData {
    id: string;
    name: string;
    createdAt: number;
    mode: PunniMode;
    messages: SessionMessage[];
}

// ── Plan schema (mirrored from src/modes/plan.ts; kept here so webview can use it) ──

export interface PlanStep {
    id: string;
    description: string;
    files_touched: string[];
    verification: string;
}

export interface Plan {
    title: string;
    context: string;
    steps: PlanStep[];
    risks: string[];
    open_questions: string[];
}

export type PermissionDecision =
    | 'allow-once'
    | 'allow-session'
    | 'always-allow'
    | 'deny'
    | 'always-deny';

// ── Loop Agent types ──────────────────────────────────────────────────────────

export type TaskStatus = 'pending' | 'done' | 'skipped' | 'failed' | 'in-progress';

export interface TaskSummary {
    id: string;
    text: string;
    status: TaskStatus;
    indent: number;
}

// ── Attachment types ──────────────────────────────────────────────────────────

/** Metadata about an attachment shown in the strip (no raw data). */
export interface AttachmentMeta {
    id: string;
    name: string;
    kind: 'image' | 'pdf' | 'text';
    /** Data URL (images only) used to render the thumbnail in the strip. */
    thumbnailDataUrl?: string;
}

// ── Webview → Extension ───────────────────────────────────────────────────────

export type WebviewMessage =
    | { type: 'ready' }
    /** IDs reference attachments stored in extension-host memory. */
    | { type: 'sendMessage'; text: string; attachmentIds?: string[] }
    | { type: 'cancelStream' }
    | { type: 'setMode'; mode: PunniMode }
    | { type: 'openCitation'; filePath: string; startLine: number; endLine: number }
    /** User responded to a ToolCard permission prompt. */
    | { type: 'toolPermissionResponse'; requestId: string; decision: PermissionDecision }
    /** User clicked "Save as Markdown" in the PlanRenderer. */
    | { type: 'savePlanAsMarkdown'; plan: Plan }
    /** User clicked the Stop button while Loop Agent is running. */
    | { type: 'stopLoopAgent' }
    /** User clicked the Settings button in the chat UI. */
    | { type: 'openSettings' }
    /** User clicked the "+" button — extension should open a file picker. */
    | { type: 'openAttachmentPicker' }
    /** User pasted an image from the clipboard. id is generated in the webview so
     *  the extension host can store it under the same key (no response needed). */
    | { type: 'pasteAttachment'; id: string; name: string; mimeType: string; dataUrl: string }
    /** User dismissed an attachment pill from the strip. */
    | { type: 'removeAttachment'; id: string };

// ── Extension → Webview ───────────────────────────────────────────────────────

export type ExtensionMessage =
    | { type: 'streamDelta'; messageId: string; delta: string }
    | { type: 'streamEnd'; messageId: string; citations?: Citation[] }
    | { type: 'streamError'; messageId: string; error: string }
    | { type: 'modeChanged'; mode: PunniMode }
    | { type: 'clearHistory' }
    /** Load a session's stored message history into the chat panel. */
    | { type: 'loadSession'; session: SessionData }
    /** Agent requests user permission to run a tool (shows ToolCard). */
    | {
          type: 'toolPermissionRequest';
          requestId: string;
          toolName: string;
          args: Record<string, unknown>;
      }
    /** Agent finished executing a tool (updates ToolCard with result). */
    | { type: 'toolResult'; requestId: string; toolName: string; content: string; isError: boolean }
    /** Agent hit the iteration cap — show pause notice. */
    | { type: 'agentPaused'; iteration: number; maxIterations: number }
    /** Plan mode finished parsing a valid plan — render PlanRenderer. */
    | { type: 'planReady'; messageId: string; plan: Plan; citations?: Citation[] }
    /** Loop Agent armed and task file parsed — render TaskList. */
    | { type: 'loopAgentReady'; taskFilePath: string; tasks: TaskSummary[]; total: number }
    /** A task's status changed (including in-progress, done, failed). */
    | {
          type: 'loopAgentTaskUpdate';
          taskId: string;
          status: TaskStatus;
          text: string;
          current: number;
          total: number;
      }
    /** Loop paused (cap reached, failure threshold, external edit, etc.). */
    | { type: 'loopAgentPaused'; reason: string; iteration: number }
    /** Loop completed all tasks. */
    | { type: 'loopAgentDone'; completed: number; failed: number; total: number }
    /** Recent tool/iteration log entry for the log tail. */
    | { type: 'loopAgentLog'; entry: string }
    /** Ollama reachability status — disables/enables the chat input. */
    | { type: 'ollamaStatus'; ok: boolean; message?: string; latencyMs?: number }
    /** File picker returned new attachments — add to the attachment strip. */
    | { type: 'attachmentsAdded'; attachments: AttachmentMeta[] }
    /** VLM is currently analysing images (status update for UI). */
    | { type: 'vlmStatus'; messageId: string; status: string }
    /** Agent role status used to animate avatar/capsule in the chat UI. */
    | { type: 'agentStatus'; role: AgentRole; phase: 'start' | 'finish' };

export interface Citation {
    filePath: string;
    startLine: number;
    endLine: number;
    label: string;
}
