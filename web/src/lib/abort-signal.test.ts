import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { combineAbortSignals } from "./abort-signal";

describe("combineAbortSignals", () => {
    test("works when native AbortSignal.any is unavailable (older WebKit / WebView2)", () => {
        const originalAny = AbortSignal.any;
        // Simulate Safari <17.4 / Chromium <116
        (AbortSignal as unknown as { any?: unknown }).any = undefined;
        try {
            const first = new AbortController();
            const second = new AbortController();
            const combined = combineAbortSignals([first.signal, second.signal]);

            assert.equal(combined.aborted, false);
            second.abort("batch-cancelled");
            assert.equal(combined.aborted, true);
            assert.equal(combined.reason, "batch-cancelled");
        } finally {
            (AbortSignal as unknown as { any?: unknown }).any = originalAny;
        }
    });

    test("immediately aborts with the already-aborted signal reason in fallback mode", () => {
        const originalAny = AbortSignal.any;
        (AbortSignal as unknown as { any?: unknown }).any = undefined;
        try {
            const aborted = new AbortController();
            aborted.abort("already-stopped");
            const active = new AbortController();
            const combined = combineAbortSignals([active.signal, aborted.signal]);

            assert.equal(combined.aborted, true);
            assert.equal(combined.reason, "already-stopped");
        } finally {
            (AbortSignal as unknown as { any?: unknown }).any = originalAny;
        }
    });

    test("returns the single active signal directly when only one is supplied", () => {
        const only = new AbortController();
        assert.equal(combineAbortSignals([only.signal, undefined]), only.signal);
    });
});
