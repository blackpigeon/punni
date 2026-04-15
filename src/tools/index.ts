// Tool registry — exposes the 7 Phase-1 tools to the Agent Orchestrator.
// See docs/SPEC.md §7.
// Stub: implementations land in milestone M4.

export const TOOL_NAMES = [
    'read_file',
    'write_file',
    'edit_file',
    'list_directory',
    'search_codebase',
    'run_terminal_command',
    'rag_query'
] as const;

export type ToolName = typeof TOOL_NAMES[number];
