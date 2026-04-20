// Typed wrapper over vscode.workspace.getConfiguration('punni').
// Mirrors all properties declared in package.json#contributes.configuration.

import * as vscode from 'vscode';

export interface PunniSettings {
    ollama: {
        url: string;
        chatModel: string;
        embeddingModel: string;
        requestTimeoutMs: number;
        keepAliveSec: number;
    };
    qdrant: {
        url: string;
        apiKey: string;
        collectionPrefix: string;
        distance: 'Cosine' | 'Euclid' | 'Dot';
    };
    rag: {
        chunkSize: number;
        chunkOverlap: number;
        topK: number;
        topN: number;
        mmrLambda: number;
        maxContextTokens: number;
        fallback: { maxChunks: number };
    };
    indexer: {
        debounceMs: number;
        maxConcurrency: number;
        extraIgnore: string[];
    };
    agent: {
        maxIterations: number;
        defaultPermission: 'ask' | 'allow' | 'deny';
    };
    loopAgent: {
        maxIterations: number;
        maxIterationsPerTask: number;
        allowedCommands: string[];
        deniedCommands: string[];
        continueOnFailure: boolean;
        writeProgressLog: boolean;
    };
    vlm: {
        model:       string;
        maxImages:   number;
        pdfMaxPages: number;
    };
    ui: { streaming: boolean };
    logLevel: 'error' | 'warn' | 'info' | 'debug';
    telemetry: { enabled: boolean };
}

/** Read all Punni settings from VS Code workspace configuration. */
export function getSettings(): PunniSettings {
    const cfg = vscode.workspace.getConfiguration('punni');
    return {
        ollama: {
            url:              cfg.get<string> ('ollama.url',              'http://localhost:11434'),
            chatModel:        cfg.get<string> ('ollama.chatModel',        'llama3.1:8b-instruct-q4_K_M'),
            embeddingModel:   cfg.get<string> ('ollama.embeddingModel',   'nomic-embed-text'),
            requestTimeoutMs: cfg.get<number> ('ollama.requestTimeoutMs', 120_000),
            keepAliveSec:     cfg.get<number> ('ollama.keepAliveSec',     600),
        },
        qdrant: {
            url:              cfg.get<string>                     ('qdrant.url',              ''),
            apiKey:           cfg.get<string>                     ('qdrant.apiKey',           ''),
            collectionPrefix: cfg.get<string>                     ('qdrant.collectionPrefix', 'punni'),
            distance:         cfg.get<'Cosine' | 'Euclid' | 'Dot'>('qdrant.distance',         'Cosine'),
        },
        rag: {
            chunkSize:        cfg.get<number>('rag.chunkSize',        1500),
            chunkOverlap:     cfg.get<number>('rag.chunkOverlap',     150),
            topK:             cfg.get<number>('rag.topK',             12),
            topN:             cfg.get<number>('rag.topN',             6),
            mmrLambda:        cfg.get<number>('rag.mmrLambda',        0.5),
            maxContextTokens: cfg.get<number>('rag.maxContextTokens', 8000),
            fallback: {
                maxChunks:    cfg.get<number>('rag.fallback.maxChunks', 20_000),
            },
        },
        indexer: {
            debounceMs:      cfg.get<number>  ('indexer.debounceMs',      500),
            maxConcurrency:  cfg.get<number>  ('indexer.maxConcurrency',  4),
            extraIgnore:     cfg.get<string[]>('indexer.extraIgnore',     []),
        },
        agent: {
            maxIterations:     cfg.get<number>              ('agent.maxIterations',     25),
            defaultPermission: cfg.get<'ask' | 'allow' | 'deny'>('agent.defaultPermission', 'ask'),
        },
        loopAgent: {
            maxIterations:        cfg.get<number>  ('loopAgent.maxIterations',        200),
            maxIterationsPerTask: cfg.get<number>  ('loopAgent.maxIterationsPerTask', 30),
            allowedCommands:      cfg.get<string[]>('loopAgent.allowedCommands',      []),
            deniedCommands:       cfg.get<string[]>('loopAgent.deniedCommands',       []),
            continueOnFailure:    cfg.get<boolean> ('loopAgent.continueOnFailure',    false),
            writeProgressLog:     cfg.get<boolean> ('loopAgent.writeProgressLog',     true),
        },
        vlm: {
            model:       cfg.get<string>('vlm.model',       ''),
            maxImages:   cfg.get<number>('vlm.maxImages',   5),
            pdfMaxPages: cfg.get<number>('vlm.pdfMaxPages', 10),
        },
        ui: {
            streaming: cfg.get<boolean>('ui.streaming', true),
        },
        logLevel: cfg.get<'error' | 'warn' | 'info' | 'debug'>('logLevel', 'info'),
        telemetry: {
            enabled: cfg.get<boolean>('telemetry.enabled', false),
        },
    };
}
