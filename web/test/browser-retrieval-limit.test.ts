import { expect, test } from "bun:test";
import { createRetrievalLimit } from "@/services/browser-retrieval-limit";

test("a cancelled waiter never starts, later work still proceeds after an error in the queue", async () => {
    const slot = createRetrievalLimit(1);
    const controller = new AbortController();
    const calls: number[] = [];
    let finish: () => void = () => undefined;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const first = slot(undefined, async () => { calls.push(1); await hold; });
    const cancelled = slot(controller.signal, async () => { calls.push(2); });
    const failed = slot(undefined, async () => { calls.push(3); throw new Error("retry"); });
    const last = slot(undefined, async () => { calls.push(4); });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual([1]);
    finish();
    await first;
    await expect(failed).rejects.toThrow("retry");
    await last;
    expect(calls).toEqual([1, 3, 4]);
});

test("cancellation between granting a slot and starting work also releases capacity", async () => {
    const slot = createRetrievalLimit(1);
    const controller = new AbortController();
    const initial = slot(controller.signal, async () => "should not run");
    controller.abort();
    await expect(initial).rejects.toMatchObject({ name: "AbortError" });
    await expect(slot(undefined, async () => "complete")).resolves.toBe("complete");
});
