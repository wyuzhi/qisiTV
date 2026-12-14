import { describe, expect, test } from "bun:test";
import type { InternalAxiosRequestConfig } from "axios";

import { apiClient } from "../src/services/api/request";
import { fetchingTaskOutcome, readyTaskOutcome } from "../src/lib/task-outcome";
import {
    createGenerationTaskSubscriptionService,
    queryGenerationTasksBatch,
    type GenerationTask,
    type GenerationTaskDeliveryProgress,
} from "../src/services/api/task-center";

function makeTask(id: string, overrides: Partial<GenerationTask> = {}): GenerationTask {
    return {
        id,
        type: "canvas_image",
        status: "running",
        prompt: `prompt-${id}`,
        attempts: 1,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        ...overrides,
    };
}

function flushMicrotasks(rounds = 8) {
    let p = Promise.resolve();
    for (let i = 0; i < rounds; i += 1) {
        p = p.then(() => undefined);
    }
    return p;
}

function createFakeTimerHarness() {
    let nextId = 1;
    const timers = new Map<number, { callback: () => void; delayMs: number }>();
    const scheduledDelays: number[] = [];
    const setTimer = (callback: () => void, delayMs: number) => {
        const id = nextId++;
        timers.set(id, { callback, delayMs });
        scheduledDelays.push(delayMs);
        return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (timer: ReturnType<typeof setTimeout>) => {
        timers.delete(timer as unknown as number);
    };
    const runNextTimer = async () => {
        const first = timers.entries().next();
        if (first.done) throw new Error("expected a scheduled timer");
        const [id, entry] = first.value;
        timers.delete(id);
        entry.callback();
        await flushMicrotasks();
    };
    return {
        setTimer,
        clearTimer,
        timers,
        scheduledDelays,
        runNextTimer,
    };
}

describe("batched generation task subscription service", () => {
    test("coalesces 116 separate subscribe calls into 3 batched queries (50 + 50 + 16) and skips unchanged re-notifications", async () => {
        const harness = createFakeTimerHarness();
        const batchCalls: string[][] = [];
        const snapshots = new Map<string, GenerationTask>();
        for (let i = 0; i < 116; i += 1) {
            const id = `task-${String(i).padStart(3, "0")}`;
            snapshots.set(id, makeTask(id, { status: "running", progress: 10 }));
        }

        const service = createGenerationTaskSubscriptionService({
            queryTask: async (id) => snapshots.get(id)!,
            queryTasksBatch: async (ids) => {
                batchCalls.push([...ids]);
                return ids.map((id) => snapshots.get(id)!).filter(Boolean);
            },
            waitTask: async () => {
                throw new Error("batched subscription should not invoke per-task waitTask");
            },
            notifyTaskChanged: () => undefined,
            pollIntervalMs: 2_000,
            setTimer: harness.setTimer,
            clearTimer: harness.clearTimer,
        });

        const received = new Map<string, GenerationTask[]>();
        const unsubs: Array<() => void> = [];
        for (let i = 0; i < 116; i += 1) {
            const id = `task-${String(i).padStart(3, "0")}`;
            received.set(id, []);
            unsubs.push(
                service.subscribe([id], (task) => {
                    received.get(id)!.push(task);
                }),
            );
        }

        await flushMicrotasks();
        expect(batchCalls.map((chunk) => chunk.length)).toEqual([50, 50, 16]);
        expect(received.get("task-000")?.length).toBe(1);
        expect(received.get("task-115")?.length).toBe(1);
        expect(harness.scheduledDelays).toEqual([2_000]);

        // Second poll returns identical snapshots: listeners must not re-fire.
        await harness.runNextTimer();
        expect(batchCalls.length).toBe(6);
        expect(received.get("task-000")?.length).toBe(1);
        expect(received.get("task-055")?.length).toBe(1);

        // Third poll changes only task-055: only its listener fires again.
        snapshots.set("task-055", makeTask("task-055", { status: "running", progress: 65, updatedAt: "2026-12-10T00:00:05.000Z" }));
        await harness.runNextTimer();
        expect(received.get("task-000")?.length).toBe(1);
        expect(received.get("task-055")?.length).toBe(2);
        expect(received.get("task-055")?.[1]?.progress).toBe(65);

        // Subscribing a second listener to an already-observed running task receives cached state immediately
        // without cancelling the existing poll timer or triggering an extra poll.
        const extraHits: GenerationTask[] = [];
        const unsubExtra = service.subscribe(["task-055"], (task) => extraHits.push(task));
        await flushMicrotasks();
        expect(extraHits.length).toBe(1);
        expect(extraHits[0]?.progress).toBe(65);
        expect(batchCalls.length).toBe(9);

        unsubExtra();
        for (const unsub of unsubs) unsub();
        await flushMicrotasks();
        expect(harness.timers.size).toBe(0);
    });

    test("shortens poll interval while retrieving, publishes/clears delivery progress, and fires completion sound only on non-ready to ready transition", async () => {
        const harness = createFakeTimerHarness();
        const deliveryEvents: Array<{ id: string; progress: GenerationTaskDeliveryProgress | undefined }> = [];
        const completedIds: string[] = [];

        const state = new Map<string, GenerationTask>([
            [
                "already-ready",
                makeTask("already-ready", {
                    status: "succeeded",
                    outcome: readyTaskOutcome(),
                    outputs: [{ outputIndex: 0, mediaType: "image", resourceId: "res-0" }],
                }),
            ],
            [
                "fetching-task",
                makeTask("fetching-task", {
                    status: "succeeded",
                    stage: "fetching_result",
                    outcome: fetchingTaskOutcome(),
                    delivery: {
                        outputs: [
                            { outputIndex: 0, downloadedBytes: 1024, totalBytes: 4096, bytesPerSecond: 512, state: "downloading" },
                        ],
                    },
                }),
            ],
        ]);

        const service = createGenerationTaskSubscriptionService({
            queryTask: async (id) => state.get(id)!,
            queryTasksBatch: async (ids) => ids.map((id) => state.get(id)!).filter(Boolean),
            waitTask: async () => {
                throw new Error("unexpected waitTask");
            },
            notifyTaskChanged: () => undefined,
            publishDeliveryProgress: (id, progress) => deliveryEvents.push({ id, progress }),
            onTaskCompleted: (task) => completedIds.push(task.id),
            pollIntervalMs: 2_000,
            retrievingPollIntervalMs: 800,
            setTimer: harness.setTimer,
            clearTimer: harness.clearTimer,
        });

        const unsub = service.subscribe(["already-ready", "fetching-task"], () => undefined);
        await flushMicrotasks();

        // Already-ready task must not play completion sound; fetching task publishes delivery and polls at 800ms.
        expect(completedIds).toEqual([]);
        expect(deliveryEvents).toEqual([
            {
                id: "fetching-task",
                progress: { outputIndex: 0, downloadedBytes: 1024, totalBytes: 4096, bytesPerSecond: 512, state: "downloading" },
            },
        ]);
        expect(harness.scheduledDelays).toEqual([800]);

        // Transition fetching-task to ready: delivery clears, completion sound fires once, polling stops.
        state.set(
            "fetching-task",
            makeTask("fetching-task", {
                status: "succeeded",
                outcome: readyTaskOutcome(),
                outputs: [{ outputIndex: 0, mediaType: "image", resourceId: "res-1" }],
            }),
        );
        await harness.runNextTimer();
        expect(completedIds).toEqual(["fetching-task"]);
        expect(deliveryEvents[deliveryEvents.length - 1]).toEqual({ id: "fetching-task", progress: undefined });
        expect(harness.timers.size).toBe(0);

        unsub();
        await flushMicrotasks();
    });

    test("hydrates settled text tasks with bounded single-task concurrency before notifying listeners", async () => {
        const harness = createFakeTimerHarness();
        const ids = Array.from({ length: 6 }, (_, i) => `text-${i}`);
        let inFlight = 0;
        let maxInFlight = 0;
        const resolvers: Array<() => void> = [];
        const delivered = new Map<string, GenerationTask>();

        const service = createGenerationTaskSubscriptionService({
            queryTask: async (id) => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                await new Promise<void>((resolve) => resolvers.push(resolve));
                inFlight -= 1;
                return makeTask(id, {
                    type: "canvas_text",
                    status: "succeeded",
                    outcome: readyTaskOutcome(),
                    resultJson: JSON.stringify({ text: `final-${id}` }),
                });
            },
            queryTasksBatch: async (batch) =>
                batch.map((id) =>
                    makeTask(id, {
                        type: "canvas_text",
                        status: "succeeded",
                        outcome: readyTaskOutcome(),
                    }),
                ),
            waitTask: async () => {
                throw new Error("unexpected waitTask");
            },
            notifyTaskChanged: () => undefined,
            hydrateConcurrency: 2,
            setTimer: harness.setTimer,
            clearTimer: harness.clearTimer,
        });

        const unsub = service.subscribe(ids, (task) => {
            delivered.set(task.id, task);
        });
        await flushMicrotasks();

        // Only 2 hydrations should be active at once despite 6 settled text tasks.
        expect(maxInFlight).toBe(2);
        expect(resolvers.length).toBe(2);
        expect(delivered.size).toBe(0);

        while (resolvers.length > 0) {
            resolvers.shift()!();
            await flushMicrotasks();
        }
        expect(maxInFlight).toBe(2);
        expect(delivered.size).toBe(6);
        expect(delivered.get("text-5")?.resultJson).toBe(JSON.stringify({ text: "final-text-5" }));
        expect(harness.timers.size).toBe(0);

        unsub();
        await flushMicrotasks();
    });

    test("applies jittered exponential backoff on batch errors and aborts on final unsubscribe", async () => {
        const runBackoffSample = async (randomValue: number) => {
            const harness = createFakeTimerHarness();
            let failCount = 0;
            let lastSignal: AbortSignal | undefined;
            const service = createGenerationTaskSubscriptionService({
                queryTask: async (id) => makeTask(id),
                queryTasksBatch: async (_ids, options) => {
                    lastSignal = options?.signal;
                    failCount += 1;
                    if (failCount <= 3) throw new Error(`transient-${failCount}`);
                    return [makeTask("flaky-1", { status: "running", progress: 25 })];
                },
                waitTask: async () => {
                    throw new Error("unexpected waitTask");
                },
                notifyTaskChanged: () => undefined,
                baseRetryDelayMs: 1_000,
                maxRetryDelayMs: 10_000,
                pollIntervalMs: 2_000,
                random: () => randomValue,
                setTimer: harness.setTimer,
                clearTimer: harness.clearTimer,
            });

            const unsub = service.subscribe(["flaky-1"], () => undefined);
            await flushMicrotasks();
            await harness.runNextTimer();
            await harness.runNextTimer();
            await harness.runNextTimer();

            unsub();
            await flushMicrotasks();
            expect(harness.timers.size).toBe(0);
            expect(lastSignal).toBeDefined();
            return harness.scheduledDelays;
        };

        // random=0 => 0.75x (750, 1500, 3000), then recovers to normal pollIntervalMs (2000).
        expect(await runBackoffSample(0)).toEqual([750, 1_500, 3_000, 2_000]);
        // random=1 => 1.25x (1250, 2500, 5000), then recovers to normal pollIntervalMs (2000).
        expect(await runBackoffSample(1)).toEqual([1_250, 2_500, 5_000, 2_000]);
    });

    test("stops polling tasks missing across 3 consecutive batch responses and aborts in-flight poll on unsubscribe", async () => {
        const harness = createFakeTimerHarness();
        let polls = 0;
        const service = createGenerationTaskSubscriptionService({
            queryTask: async (id) => makeTask(id),
            queryTasksBatch: async () => {
                polls += 1;
                return [];
            },
            waitTask: async () => {
                throw new Error("unexpected waitTask");
            },
            notifyTaskChanged: () => undefined,
            pollIntervalMs: 1_000,
            setTimer: harness.setTimer,
            clearTimer: harness.clearTimer,
        });

        const unsub = service.subscribe(["ghost-task"], () => undefined);
        await flushMicrotasks();
        await harness.runNextTimer();
        await harness.runNextTimer();
        expect(polls).toBe(3);
        expect(harness.timers.size).toBe(0);
        unsub();
        await flushMicrotasks();

        // Also verify aborting an in-flight batch request on unsubscribe.
        let capturedSignal: AbortSignal | undefined;
        let resolveStuck!: () => void;
        const abortService = createGenerationTaskSubscriptionService({
            queryTask: async (id) => makeTask(id),
            queryTasksBatch: async (_ids, options) => {
                capturedSignal = options?.signal;
                await new Promise<void>((resolve) => {
                    resolveStuck = resolve;
                });
                return [];
            },
            waitTask: async () => {
                throw new Error("unexpected waitTask");
            },
            notifyTaskChanged: () => undefined,
            setTimer: harness.setTimer,
            clearTimer: harness.clearTimer,
        });
        const unsubAbort = abortService.subscribe(["inflight-1"], () => undefined);
        await flushMicrotasks();
        expect(capturedSignal?.aborted).toBe(false);
        unsubAbort();
        await flushMicrotasks();
        expect(capturedSignal?.aborted).toBe(true);
        resolveStuck();
        await flushMicrotasks();
    });

    test("queryGenerationTasksBatch chunks 116 IDs into 3 GET /tasks?ids=... requests", async () => {
        const requests: Array<{ method?: string; url?: string; ids?: string; timeout?: number }> = [];
        const prevAdapter = apiClient.defaults.adapter;
        apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
            const idsParam = typeof config.params?.ids === "string" ? config.params.ids : "";
            requests.push({ method: config.method, url: config.url, ids: idsParam, timeout: config.timeout });
            const chunk = idsParam ? idsParam.split(",") : [];
            return {
                data: { code: 0, data: chunk.map((id) => makeTask(id)), msg: "ok" },
                status: 200,
                statusText: "OK",
                headers: {},
                config,
            };
        };
        try {
            const ids = Array.from({ length: 116 }, (_, i) => `t-${i}`);
            const rows = await queryGenerationTasksBatch([...ids, "t-0", "  "]);
            expect(rows.length).toBe(116);
            expect(requests.length).toBe(3);
            expect(requests.map((r) => r.ids?.split(",").length)).toEqual([50, 50, 16]);
            expect(requests.every((r) => r.method === "get" && r.url === "/tasks" && r.timeout === 20_000)).toBe(true);
        } finally {
            apiClient.defaults.adapter = prevAdapter;
        }
    });
});
