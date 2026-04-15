import * as vscode from 'vscode';

/**
 * Punni extension entry point.
 *
 * Phase 1 scaffold: command registrations and output-channel plumbing are wired up,
 * but the underlying mode handlers, RAG pipeline, and tool runtime are stubs.
 * See docs/SPEC.md for the full design.
 */

let outputChannel: vscode.LogOutputChannel | undefined;

export function activate(context: vscode.ExtensionContext): void {
    outputChannel = vscode.window.createOutputChannel('Punni', { log: true });
    outputChannel.info('Punni activating…');

    context.subscriptions.push(outputChannel);

    // Command registrations (stubs — implementations land in later milestones).
    const commands: Array<[string, (...args: unknown[]) => unknown]> = [
        ['punni.openChat',          () => notImplemented('openChat')],
        ['punni.setMode.ask',       () => notImplemented('setMode.ask')],
        ['punni.setMode.agent',     () => notImplemented('setMode.agent')],
        ['punni.setMode.plan',      () => notImplemented('setMode.plan')],
        ['punni.loopAgent.start',   () => notImplemented('loopAgent.start')],
        ['punni.loopAgent.stop',    () => notImplemented('loopAgent.stop')],
        ['punni.rebuildIndex',      () => notImplemented('rebuildIndex')],
        ['punni.showIndexStats',    () => notImplemented('showIndexStats')]
    ];

    for (const [id, handler] of commands) {
        context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    }

    outputChannel.info('Punni activated.');
}

export function deactivate(): void {
    outputChannel?.info('Punni deactivated.');
}

function notImplemented(name: string): void {
    const msg = `Punni: '${name}' is not implemented yet (see docs/SPEC.md).`;
    outputChannel?.warn(msg);
    void vscode.window.showInformationMessage(msg);
}
