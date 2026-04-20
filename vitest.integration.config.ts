import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['test/integration/**/*.test.ts'],
        environment: 'node',
        // Integration tests may be slow (LLM inference, Qdrant I/O).
        testTimeout: 60_000,
        hookTimeout: 30_000,
        // Run sequentially — integration tests share external services.
        pool: 'forks',
        poolOptions: { forks: { singleFork: true } },
    },
});
