/**
 * Combines multiple AbortSignals into a single signal.
 * Falls back to an AbortController bridge on older WebKit (<17.4) and
 * Chromium/WebView2 (<116) engines where `AbortSignal.any` is unavailable.
 */
export function combineAbortSignals(signals: ReadonlyArray<AbortSignal | null | undefined>): AbortSignal {
    const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
    if (active.length === 0) return new AbortController().signal;
    if (active.length === 1) return active[0];
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
        return AbortSignal.any(active);
    }
    const controller = new AbortController();
    const aborted = active.find((signal) => signal.aborted);
    if (aborted) {
        controller.abort(aborted.reason);
        return controller.signal;
    }
    const listeners: Array<{ signal: AbortSignal; handler: () => void }> = [];
    const cleanup = () => {
        for (const { signal, handler } of listeners) {
            signal.removeEventListener("abort", handler);
        }
        listeners.length = 0;
    };
    for (const signal of active) {
        const handler = () => {
            cleanup();
            controller.abort(signal.reason);
        };
        listeners.push({ signal, handler });
        signal.addEventListener("abort", handler, { once: true });
    }
    return controller.signal;
}
