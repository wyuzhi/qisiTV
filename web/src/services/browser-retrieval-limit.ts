// Queue only GETs and local materialization. Never enqueue a billable submit.
export function createRetrievalLimit(capacity: number) {
    let active = 0;
    const waiting = new Set<() => void>();
    const acquire = (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        if (active < capacity) {
            active++;
            return;
        }
        return new Promise<void>((resolve, reject) => {
            const start = () => {
                signal?.removeEventListener("abort", cancel);
                resolve();
            };
            const cancel = () => {
                waiting.delete(start);
                reject(signal?.reason);
            };
            waiting.add(start);
            signal?.addEventListener("abort", cancel, { once: true });
        });
    };

    return async function run<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
        await acquire(signal);
        try {
            signal?.throwIfAborted();
            return await operation();
        } finally {
            const next = waiting.values().next().value;
            if (next) {
                waiting.delete(next);
                next();
            } else active--;
        }
    };
}
