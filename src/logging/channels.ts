// Output channel registry for the Punni extension.
// Call initChannels() once during activate(); use getChannels() everywhere else.

import * as vscode from 'vscode';

export interface Channels {
    /** Main channel — general info, warnings, errors. */
    punni: vscode.LogOutputChannel;
    /** File-indexing pipeline progress. */
    indexing: vscode.LogOutputChannel;
    /** Agent-mode tool invocation trace. */
    agent: vscode.LogOutputChannel;
    /** Loop Agent iteration trace. */
    loopAgent: vscode.LogOutputChannel;
    /** Structured audit log (one JSON line per tool invocation). Plain OutputChannel so callers control format. */
    audit: vscode.OutputChannel;
}

let _channels: Channels | undefined;

/**
 * Create all output channels and register them for disposal.
 * Must be called exactly once, at extension activation.
 */
export function initChannels(subscriptions: vscode.Disposable[]): Channels {
    _channels = {
        punni:     vscode.window.createOutputChannel('Punni',             { log: true }),
        indexing:  vscode.window.createOutputChannel('Punni: Indexing',   { log: true }),
        agent:     vscode.window.createOutputChannel('Punni: Agent',      { log: true }),
        loopAgent: vscode.window.createOutputChannel('Punni: Loop Agent', { log: true }),
        audit:     vscode.window.createOutputChannel('Punni: Audit'),
    };

    subscriptions.push(
        _channels.punni,
        _channels.indexing,
        _channels.agent,
        _channels.loopAgent,
        _channels.audit,
    );

    return _channels;
}

/**
 * Access the channel registry after initChannels() has been called.
 * Throws if called before activation.
 */
export function getChannels(): Channels {
    if (!_channels) {
        throw new Error('Punni: channels not initialised — call initChannels() first.');
    }
    return _channels;
}
