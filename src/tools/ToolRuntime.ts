// ToolRuntime — schema-validate → permission check → execute → structured result.
// Tool implementations live in this file to avoid premature abstraction.
// See docs/SPEC.md §7.

import * as fs      from 'node:fs';
import * as path    from 'node:path';
import * as cp      from 'node:child_process';
import type { Sandbox }            from '../agent/Sandbox.js';
import type { PermissionManager }  from '../agent/PermissionManager.js';
import type { Channels }           from '../logging/channels.js';
import type { Retriever }          from '../rag/Retriever.js';
import type { PunniSettings }      from '../config/Settings.js';

// ── Public types ──────────────────────────────────────────────────────────────

export interface ToolCall {
    id:        string;
    name:      string;
    arguments: Record<string, unknown>;
}

export interface ToolResult {
    toolCallId: string;
    toolName:   string;
    content:    string;
    isError:    boolean;
}

export interface ToolRuntimeDeps {
    sandbox:       Sandbox;
    permissions:   PermissionManager;
    channels:      Channels;
    workspaceRoot: string;
    retriever:     Retriever;
    settings:      PunniSettings;
    onToolStart:   (call: ToolCall) => void;
    onToolEnd:     (result: ToolResult) => void;
}

// ── ToolRuntime ───────────────────────────────────────────────────────────────

export class ToolRuntime {
    constructor(private readonly deps: ToolRuntimeDeps) {}

    async run(call: ToolCall, opts: { bypass?: boolean } = {}): Promise<ToolResult> {
        const { deps } = this;

        // Permission gate.
        const allowed = await deps.permissions.check(call.name, call.arguments, opts);
        if (!allowed) {
            const result: ToolResult = {
                toolCallId: call.id,
                toolName:   call.name,
                content:    `Permission denied for tool "${call.name}".`,
                isError:    true,
            };
            deps.onToolEnd(result);
            return result;
        }

        deps.onToolStart(call);
        deps.channels.agent.info(`[Agent] tool=${call.name} args=${JSON.stringify(call.arguments).slice(0, 200)}`);

        try {
            const content = await this.execute(call);
            const result: ToolResult = {
                toolCallId: call.id,
                toolName:   call.name,
                content,
                isError:    false,
            };
            deps.channels.agent.debug(`[Agent] tool=${call.name} result=${content.slice(0, 200)}`);
            deps.onToolEnd(result);
            return result;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            deps.channels.agent.warn(`[Agent] tool=${call.name} error: ${msg}`);
            const result: ToolResult = {
                toolCallId: call.id,
                toolName:   call.name,
                content:    `Error: ${msg}`,
                isError:    true,
            };
            deps.onToolEnd(result);
            return result;
        }
    }

    // ── Dispatch ──────────────────────────────────────────────────────────────

    private execute(call: ToolCall): Promise<string> {
        const a = call.arguments;
        switch (call.name) {
            case 'read_file':
                return toolReadFile(a, this.deps.sandbox);
            case 'write_file':
                return toolWriteFile(a, this.deps.sandbox);
            case 'edit_file':
                return toolEditFile(a, this.deps.sandbox);
            case 'list_directory':
                return toolListDirectory(a, this.deps.sandbox);
            case 'search_codebase':
                return toolSearchCodebase(a, this.deps.workspaceRoot);
            case 'run_terminal_command':
                return toolRunTerminalCommand(a, this.deps.workspaceRoot);
            case 'rag_query':
                return toolRagQuery(a, this.deps.retriever, this.deps.settings);
            default:
                return Promise.reject(new Error(`Unknown tool: "${call.name}"`));
        }
    }
}

// ── Tool implementations ──────────────────────────────────────────────────────

// read_file

async function toolReadFile(
    args:    Record<string, unknown>,
    sandbox: Sandbox,
): Promise<string> {
    const filePath  = requireString(args, 'path');
    const resolved  = sandbox.resolve(filePath);
    const startLine = args['startLine'] != null ? Number(args['startLine']) : undefined;
    const endLine   = args['endLine']   != null ? Number(args['endLine'])   : undefined;

    const raw = fs.readFileSync(resolved, 'utf8');

    if (startLine == null && endLine == null) {
        return raw;
    }

    const lines = raw.split('\n');
    const from  = (startLine ?? 1) - 1;       // to 0-based
    const to    = endLine != null ? endLine : lines.length;
    const slice = lines.slice(from, to);
    return slice.join('\n');
}

// write_file

async function toolWriteFile(
    args:    Record<string, unknown>,
    sandbox: Sandbox,
): Promise<string> {
    const filePath = requireString(args, 'path');
    const content  = requireString(args, 'content');
    const resolved = sandbox.resolve(filePath);

    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content, 'utf8');
    return `Written ${content.length} characters to "${filePath}".`;
}

// edit_file

async function toolEditFile(
    args:    Record<string, unknown>,
    sandbox: Sandbox,
): Promise<string> {
    const filePath   = requireString(args, 'path');
    const oldString  = requireString(args, 'oldString');
    const newString  = requireString(args, 'newString');
    const replaceAll = args['replaceAll'] === true;
    const resolved   = sandbox.resolve(filePath);

    const original = fs.readFileSync(resolved, 'utf8');

    if (!original.includes(oldString)) {
        throw new Error(`oldString not found in "${filePath}".`);
    }

    const edited = replaceAll
        ? original.split(oldString).join(newString)
        : original.replace(oldString, newString);

    fs.writeFileSync(resolved, edited, 'utf8');

    const count = replaceAll
        ? (original.split(oldString).length - 1)
        : 1;
    return `Replaced ${count} occurrence(s) in "${filePath}".`;
}

// list_directory

async function toolListDirectory(
    args:    Record<string, unknown>,
    sandbox: Sandbox,
): Promise<string> {
    const dirPath  = requireString(args, 'path');
    const resolved = sandbox.resolve(dirPath);
    const recursive = args['recursive'] === true;
    const maxDepth  = args['maxDepth'] != null ? Number(args['maxDepth']) : 3;

    const entries = collectEntries(resolved, resolved, recursive, maxDepth, 0);
    if (entries.length === 0) return '(empty directory)';
    return entries.join('\n');
}

function collectEntries(
    base:      string,
    current:   string,
    recursive: boolean,
    maxDepth:  number,
    depth:     number,
): string[] {
    const items = fs.readdirSync(current, { withFileTypes: true });
    const result: string[] = [];

    for (const item of items) {
        const rel = path.relative(base, path.join(current, item.name));
        result.push(item.isDirectory() ? `${rel}/` : rel);
        if (recursive && item.isDirectory() && depth < maxDepth) {
            result.push(...collectEntries(
                base,
                path.join(current, item.name),
                recursive,
                maxDepth,
                depth + 1,
            ));
        }
    }
    return result;
}

// search_codebase (ripgrep)

function toolSearchCodebase(
    args:          Record<string, unknown>,
    workspaceRoot: string,
): Promise<string> {
    return new Promise((resolve, reject) => {
        const pattern        = requireString(args, 'pattern');
        const glob           = args['glob']           != null ? String(args['glob'])           : undefined;
        const caseInsensitive = args['caseInsensitive'] === true;
        const maxResults     = args['maxResults']     != null ? Number(args['maxResults'])     : 100;

        const rgArgs = ['--json', '--max-count', String(maxResults)];
        if (caseInsensitive) rgArgs.push('-i');
        if (glob) rgArgs.push('--glob', glob);
        rgArgs.push(pattern, workspaceRoot);

        const child = cp.spawn('rg', rgArgs, { cwd: workspaceRoot });

        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });

        child.on('error', err => {
            reject(new Error(`ripgrep not found or failed to start: ${err.message}`));
        });

        child.on('close', code => {
            if (code !== 0 && code !== 1) {
                // rg exits 1 when no matches — that's fine. Other codes are errors.
                reject(new Error(`ripgrep exited with code ${code}: ${stderr.trim()}`));
                return;
            }
            if (!stdout.trim()) {
                resolve('No matches found.');
                return;
            }
            // Parse JSON lines and format as readable output.
            const lines = stdout.trim().split('\n');
            const matches: string[] = [];
            for (const line of lines) {
                try {
                    const obj = JSON.parse(line) as { type: string; data: RgMatch };
                    if (obj.type === 'match') {
                        const m    = obj.data;
                        const file = path.relative(workspaceRoot, m.path.text);
                        const num  = m.line_number;
                        const text = m.lines.text.replace(/\n$/, '');
                        matches.push(`${file}:${num}: ${text}`);
                    }
                } catch { /* skip malformed lines */ }
            }
            resolve(matches.length > 0 ? matches.join('\n') : 'No matches found.');
        });
    });
}

interface RgMatch {
    path:        { text: string };
    line_number: number;
    lines:       { text: string };
}

// run_terminal_command

function toolRunTerminalCommand(
    args:          Record<string, unknown>,
    workspaceRoot: string,
): Promise<string> {
    return new Promise((resolve, reject) => {
        const command   = requireString(args, 'command');
        const timeoutMs = args['timeoutMs'] != null ? Number(args['timeoutMs']) : 30_000;

        const child = cp.spawn(command, {
            cwd:   workspaceRoot,
            shell: true,
            timeout: timeoutMs,
        });

        let stdout = '';
        let stderr = '';

        child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
        child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });

        child.on('error', err => {
            reject(new Error(`Command failed to start: ${err.message}`));
        });

        child.on('close', code => {
            const parts: string[] = [];
            if (stdout) parts.push(`stdout:\n${stdout.trimEnd()}`);
            if (stderr) parts.push(`stderr:\n${stderr.trimEnd()}`);
            parts.push(`exit_code: ${code ?? 'null'}`);
            resolve(parts.join('\n\n'));
        });
    });
}

// rag_query

async function toolRagQuery(
    args:      Record<string, unknown>,
    retriever: Retriever,
    settings:  PunniSettings,
): Promise<string> {
    const query = requireString(args, 'query');
    const topK  = args['topK'] != null ? Number(args['topK']) : settings.rag.topK;

    const { context, citations } = await retriever.retrieve({
        query,
        topK,
        topN:             topK,
        mmrLambda:        settings.rag.mmrLambda,
        maxContextTokens: settings.rag.maxContextTokens,
    });

    if (!context) return 'No relevant chunks found.';

    const header = citations.map(c => `  ${c.label}`).join('\n');
    return `Sources:\n${header}\n\n${context}`;
}

// ── Helper ────────────────────────────────────────────────────────────────────

function requireString(args: Record<string, unknown>, key: string): string {
    const val = args[key];
    if (typeof val !== 'string' || val.trim() === '') {
        throw new Error(`Tool argument "${key}" must be a non-empty string.`);
    }
    return val;
}
