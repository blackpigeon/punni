// Exponential-backoff retry helper.
// Default policy: 250 ms base, doubles each attempt, capped at 30 s, max 5 attempts.

const BASE_DELAY_MS = 250;
const MAX_DELAY_MS  = 30_000;
const MAX_ATTEMPTS  = 5;

export class RetryError extends Error {
    constructor(
        message: string,
        /** The error thrown by the last attempt. */
        readonly lastCause: unknown,
    ) {
        super(message);
        this.name = 'RetryError';
    }
}

export interface RetryOptions {
    /** Maximum number of attempts (default: 5). */
    maxAttempts?: number;
    /** AbortSignal to cancel immediately. */
    signal?: AbortSignal;
}

/**
 * Run `fn` up to `maxAttempts` times, waiting an exponentially increasing delay
 * between failures.  Returns the first successful result, or throws `RetryError`
 * wrapping the last error if all attempts fail.
 *
 * @param fn     Called with the zero-based attempt index.
 * @param opts   Optional override for maxAttempts and AbortSignal.
 */
export async function withRetry<T>(
    fn: (attempt: number) => Promise<T>,
    opts?: RetryOptions,
): Promise<T> {
    const maxAttempts = opts?.maxAttempts ?? MAX_ATTEMPTS;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        opts?.signal?.throwIfAborted();

        try {
            return await fn(attempt);
        } catch (err) {
            lastError = err;
            if (attempt === maxAttempts - 1) break;

            const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
            await sleep(delay, opts?.signal);
        }
    }

    throw new RetryError(
        `Failed after ${maxAttempts} attempt(s): ${String(lastError)}`,
        lastError,
    );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        if (signal) {
            signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(signal.reason);
            }, { once: true });
        }
    });
}
