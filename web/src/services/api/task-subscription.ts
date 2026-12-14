import { GENERATION_RESULT_FETCH_STAGE } from "@/lib/generation-delivery-progress";
import { isBrowserRetrievalPaused, normalizeTaskOutcome } from "@/lib/task-outcome";
import type { GenerationTask, GenerationTaskDeliveryProgress, TaskStatus } from "@/services/api/task-center";

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_RETRIEVING_POLL_INTERVAL_MS = 800;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_HYDRATE_CONCURRENCY = 4;
const MAX_MISSING_BATCH_POLLS = 3;

export type GenerationTaskSubscriptionDependencies = {
    queryTask(id: string, options?: { signal?: AbortSignal }): Promise<GenerationTask>;
    queryTasksBatch?(ids: readonly string[], options?: { signal?: AbortSignal }): Promise<GenerationTask[]>;
    waitTask(
        id: string,
        options?: { initialTask?: GenerationTask; onTaskUpdate?: (task: GenerationTask) => void; signal?: AbortSignal },
    ): Promise<GenerationTask>;
    notifyTaskChanged?: (task: GenerationTask) => void;
    publishDeliveryProgress?: (taskId: string, progress: GenerationTaskDeliveryProgress | undefined) => void;
    onTaskCompleted?: (task: GenerationTask) => void;
    pollIntervalMs?: number;
    retrievingPollIntervalMs?: number;
    batchSize?: number;
    hydrateConcurrency?: number;
    baseRetryDelayMs?: number;
    maxRetryDelayMs?: number;
    random?: () => number;
    setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

function isTerminalTaskStatus(status?: TaskStatus) {
    return status === "succeeded" || status === "failed" || status === "cancelled";
}

function isPausedGenerationDelivery(task: Pick<GenerationTask, "stage" | "outputs">) {
    if (task.stage === "delivery_paused" || task.stage === "delivery_timed_out") return true;
    return (task.outputs ?? []).some(
        (item) => item?.materializationErrorCode === "delivery_paused" || item?.materializationErrorCode === "delivery_timed_out",
    );
}

function isSettledForSubscription(task: GenerationTask | undefined): boolean {
    if (!task) return false;
    if (task.status === "text_replay") return true;
    const outcome = normalizeTaskOutcome(task.outcome);
    if (outcome) {
        if (outcome.phase === "ready" || outcome.phase === "failed") return true;
        if (outcome.phase === "retrievable" && task.status === "succeeded" && isPausedGenerationDelivery(task)) return true;
        return false;
    }
    return isTerminalTaskStatus(task.status);
}

function isRetrievingTask(task: GenerationTask | undefined): boolean {
    if (!task) return false;
    const outcome = normalizeTaskOutcome(task.outcome);
    return (
        Boolean(task.delivery)
        || task.stage === GENERATION_RESULT_FETCH_STAGE
        || outcome?.phase === "fetching"
        || outcome?.phase === "retrievable"
    );
}

function needsFullTaskHydration(task: GenerationTask): boolean {
    if (task.status === "text_replay") {
        return !task.textDraft && !task.resultJson;
    }
    if (task.status !== "succeeded") return false;
    if (task.type === "canvas_text" || task.type === "text") {
        return !task.resultJson && !task.textDraft;
    }
    const outcome = normalizeTaskOutcome(task.outcome);
    if (outcome && outcome.phase !== "ready") return false;
    return (!task.outputs || task.outputs.length === 0) && !task.resultJson;
}

function hasTaskSnapshotChanged(previous: GenerationTask | undefined, next: GenerationTask): boolean {
    if (!previous) return true;
    if (
        previous.status !== next.status
        || previous.stage !== next.stage
        || previous.progress !== next.progress
        || previous.updatedAt !== next.updatedAt
        || previous.completedAt !== next.completedAt
        || previous.resultState !== next.resultState
        || previous.error !== next.error
        || previous.errorCode !== next.errorCode
        || previous.previewUrl !== next.previewUrl
        || previous.providerRequestId !== next.providerRequestId
        || previous.providerCancelStatus !== next.providerCancelStatus
        || previous.textDraft !== next.textDraft
        || previous.resultJson !== next.resultJson
    ) {
        return true;
    }
    return (
        JSON.stringify(previous.outcome ?? null) !== JSON.stringify(next.outcome ?? null)
        || JSON.stringify(previous.outputs ?? null) !== JSON.stringify(next.outputs ?? null)
        || JSON.stringify(previous.delivery ?? null) !== JSON.stringify(next.delivery ?? null)
        || JSON.stringify(previous.referenceProgress ?? null) !== JSON.stringify(next.referenceProgress ?? null)
    );
}

function dispatchTaskUpdated(dependencies: GenerationTaskSubscriptionDependencies, task: GenerationTask) {
    // Auxiliary broadcast failures must never prevent direct subscribers
    // from receiving a durable task update.
    try {
        if (dependencies.notifyTaskChanged) dependencies.notifyTaskChanged(task);
        else if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent("canvas:task-updated", { detail: { task } }));
        }
    } catch (error) {
        console.warn("生成任务的辅助通知失败，本地订阅者已正常更新", { taskId: task.id, error });
    }
}

function computeRetryDelay(
    attempt: number,
    baseRetryDelayMs: number,
    maxRetryDelayMs: number,
    jitterRandom?: () => number,
) {
    const exponent = Math.max(0, Math.min(attempt - 1, 6));
    const raw = Math.min(maxRetryDelayMs, baseRetryDelayMs * (2 ** exponent));
    if (!jitterRandom || raw <= 0) return raw;
    const factor = 0.75 + Math.min(1, Math.max(0, jitterRandom())) * 0.5;
    return Math.max(1, Math.round(raw * factor));
}

function createLegacyTaskSubscriptionService(dependencies: GenerationTaskSubscriptionDependencies) {
    type Entry = {
        listeners: Set<(task: GenerationTask) => void>;
        latest?: GenerationTask;
        observation?: Promise<void>;
        controller?: AbortController;
        retryTimer?: ReturnType<typeof setTimeout>;
        consecutiveErrors: number;
    };
    const baseRetryDelayMs = Math.max(0, dependencies.baseRetryDelayMs ?? 1000);
    const maxRetryDelayMs = Math.max(baseRetryDelayMs, dependencies.maxRetryDelayMs ?? 10_000);
    const scheduleTimer = dependencies.setTimer ?? ((cb: () => void, delayMs: number) => setTimeout(cb, delayMs));
    const cancelTimer = dependencies.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
    const entries = new Map<string, Entry>();
    const clearEntryRetry = (entry: Entry) => {
        if (entry.retryTimer !== undefined) {
            cancelTimer(entry.retryTimer);
            entry.retryTimer = undefined;
        }
    };
    const needsObservation = (entry: Entry) =>
        entry.listeners.size > 0
        && !isBrowserRetrievalPaused(entry.latest)
        && !isTerminalTaskStatus(entry.latest?.status)
        && entry.latest?.status !== "text_replay";
    const taskMadeProgress = (previous: GenerationTask | undefined, next: GenerationTask) => {
        if (isTerminalTaskStatus(next.status) || next.status === "text_replay") return true;
        if (!previous) return false;
        return previous.status !== next.status
            || previous.stage !== next.stage
            || previous.progress !== next.progress
            || Boolean(next.updatedAt && next.updatedAt !== previous.updatedAt);
    };
    const publish = (entry: Entry, task: GenerationTask) => {
        if (taskMadeProgress(entry.latest, task)) entry.consecutiveErrors = 0;
        entry.latest = task;
        for (const listener of entry.listeners) listener(task);
        dispatchTaskUpdated(dependencies, task);
    };
    const scheduleRetry = (id: string, entry: Entry) => {
        if (!needsObservation(entry) || entry.observation || entry.retryTimer !== undefined) return;
        const delayMs = computeRetryDelay(entry.consecutiveErrors, baseRetryDelayMs, maxRetryDelayMs, dependencies.random);
        entry.retryTimer = scheduleTimer(() => {
            entry.retryTimer = undefined;
            if (!needsObservation(entry)) {
                if (entry.listeners.size === 0 && !entry.observation) entries.delete(id);
                return;
            }
            entries.set(id, entry);
            observe(id, entry);
        }, delayMs);
    };
    const observe = (id: string, entry: Entry) => {
        if (entry.observation && !entry.controller?.signal.aborted) return entry.observation;
        clearEntryRetry(entry);
        const controller = new AbortController();
        entry.controller = controller;
        let failed = false;
        let observation!: Promise<void>;
        observation = (async () => {
            const initial = await dependencies.queryTask(id, { signal: controller.signal });
            if (controller.signal.aborted) return;
            publish(entry, initial);
            // text_replay 是前端自管的本地存档容器，后台没有 worker 推进；直接原样发布服务端状态与 outcome。
            if (isTerminalTaskStatus(initial.status) || initial.status === "text_replay" || isBrowserRetrievalPaused(initial)) return;
            const terminal = await dependencies.waitTask(id, {
                initialTask: initial,
                onTaskUpdate: (task) => publish(entry, task),
                signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            publish(entry, terminal);
        })()
            .catch((error) => {
                if (controller.signal.aborted || isBrowserRetrievalPaused(entry.latest)) return;
                failed = true;
                entry.consecutiveErrors += 1;
                console.warn("生成任务观察中断，将按退避策略重新建立连接", { taskId: id, attempt: entry.consecutiveErrors, error });
            })
            .finally(() => {
                // 观察结束或中断都不能永久占住 entry；仅清理当前轮次，避免覆盖新订阅者刚建立的观察。
                if (entry.observation === observation) {
                    entry.observation = undefined;
                    entry.controller = undefined;
                }
                if (entry.listeners.size === 0 && !entry.observation) {
                    clearEntryRetry(entry);
                    entries.delete(id);
                    return;
                }
                if (needsObservation(entry) && !entry.observation) {
                    if (failed) {
                        scheduleRetry(id, entry);
                    } else if (!controller.signal.aborted) {
                        entry.consecutiveErrors = Math.max(1, entry.consecutiveErrors + 1);
                        scheduleRetry(id, entry);
                    } else {
                        entries.set(id, entry);
                        observe(id, entry);
                    }
                }
            });
        entry.observation = observation;
        return observation;
    };
    return {
        subscribe(ids: readonly string[], listener: (task: GenerationTask) => void) {
            const uniqueIds = [...new Set(ids)];
            for (const id of uniqueIds) {
                const entry = entries.get(id) ?? { listeners: new Set<(task: GenerationTask) => void>(), consecutiveErrors: 0 };
                entries.set(id, entry);
                entry.listeners.add(listener);
                if (entry.latest) listener(entry.latest);
                if (entry.retryTimer !== undefined) {
                    clearEntryRetry(entry);
                    entry.consecutiveErrors = 0;
                }
                if (!isTerminalTaskStatus(entry.latest?.status) && entry.latest?.status !== "text_replay") {
                    observe(id, entry);
                }
            }
            return () => {
                for (const id of uniqueIds) {
                    const entry = entries.get(id);
                    if (!entry) continue;
                    entry.listeners.delete(listener);
                    if (entry.listeners.size === 0) {
                        // 留出一个微任务窗口，让同一轮页面切换/刷新的无缝重连复用在途观察；真卸载时立即中止后台轮询。
                        queueMicrotask(() => {
                            if (entry.listeners.size > 0) return;
                            clearEntryRetry(entry);
                            entry.controller?.abort();
                            if (!entry.observation) entries.delete(id);
                        });
                    }
                }
            };
        },
    };
}

function createBatchedTaskSubscriptionService(
    dependencies: GenerationTaskSubscriptionDependencies & {
        queryTasksBatch: NonNullable<GenerationTaskSubscriptionDependencies["queryTasksBatch"]>;
    },
) {
    type Entry = {
        listeners: Set<(task: GenerationTask) => void>;
        latest?: GenerationTask;
        hadObservation: boolean;
        startedReady: boolean;
        completedNotified: boolean;
        publishedDelivery: boolean;
        hydrating: boolean;
        hydrateController?: AbortController;
        missingCount: number;
    };

    const pollIntervalMs = Math.max(50, dependencies.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const retrievingPollIntervalMs = Math.max(50, Math.min(pollIntervalMs, dependencies.retrievingPollIntervalMs ?? DEFAULT_RETRIEVING_POLL_INTERVAL_MS));
    const batchSize = Math.max(1, Math.min(100, dependencies.batchSize ?? DEFAULT_BATCH_SIZE));
    const hydrateConcurrency = Math.max(1, dependencies.hydrateConcurrency ?? DEFAULT_HYDRATE_CONCURRENCY);
    const baseRetryDelayMs = Math.max(0, dependencies.baseRetryDelayMs ?? 1000);
    const maxRetryDelayMs = Math.max(baseRetryDelayMs, dependencies.maxRetryDelayMs ?? 10_000);
    const jitterRandom = dependencies.random ?? Math.random;
    const scheduleTimer = dependencies.setTimer ?? ((cb: () => void, delayMs: number) => setTimeout(cb, delayMs));
    const cancelTimer = dependencies.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));

    const entries = new Map<string, Entry>();
    let flushScheduled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pollInFlight = false;
    let repollRequested = false;
    let pollController: AbortController | undefined;
    let consecutiveBatchErrors = 0;

    const hydrateQueue: string[] = [];
    const hydrateQueuedSet = new Set<string>();
    let activeHydrations = 0;

    const clearPollTimer = () => {
        if (pollTimer !== undefined) {
            cancelTimer(pollTimer);
            pollTimer = undefined;
        }
    };

    const clearDelivery = (id: string, entry: Entry) => {
        if (!entry.publishedDelivery) return;
        entry.publishedDelivery = false;
        dependencies.publishDeliveryProgress?.(id, undefined);
    };

    const entryNeedsPolling = (entry: Entry) =>
        entry.listeners.size > 0
        && !entry.hydrating
        && entry.missingCount < MAX_MISSING_BATCH_POLLS
        && !isSettledForSubscription(entry.latest);

    const activePollIds = () => {
        const ids: string[] = [];
        for (const [id, entry] of entries) {
            if (entryNeedsPolling(entry)) ids.push(id);
        }
        return ids;
    };

    const hasUnobservedActiveEntry = () => {
        for (const entry of entries.values()) {
            if (entryNeedsPolling(entry) && !entry.hadObservation) return true;
        }
        return false;
    };

    const publishEntry = (id: string, entry: Entry, task: GenerationTask, forceNotify = false) => {
        const isFirst = !entry.hadObservation;
        const settled = isSettledForSubscription(task);
        if (isFirst) {
            entry.hadObservation = true;
            entry.startedReady = settled;
        }
        const changed = forceNotify || isFirst || hasTaskSnapshotChanged(entry.latest, task);
        entry.latest = task;
        entry.missingCount = 0;

        if (settled) {
            clearDelivery(id, entry);
            const outcome = normalizeTaskOutcome(task.outcome);
            const readyForSound =
                task.status === "succeeded"
                && !entry.startedReady
                && !entry.completedNotified
                && (!outcome || outcome.phase === "ready")
                && task.resultState !== "PENDING_MATERIALIZATION"
                && task.resultState !== "MATERIALIZING";
            if (readyForSound) {
                entry.completedNotified = true;
                dependencies.onTaskCompleted?.(task);
            }
        } else {
            const progress = task.delivery?.outputs[0];
            if (progress) {
                dependencies.publishDeliveryProgress?.(id, progress);
                entry.publishedDelivery = true;
            } else if (entry.publishedDelivery) {
                clearDelivery(id, entry);
            }
        }

        if (!changed) return;
        for (const listener of [...entry.listeners]) listener(task);
        dispatchTaskUpdated(dependencies, task);
    };

    const scheduleNextPoll = (delayMs: number) => {
        if (pollInFlight || flushScheduled || pollTimer !== undefined) return;
        if (activePollIds().length === 0) return;
        pollTimer = scheduleTimer(() => {
            pollTimer = undefined;
            void runPollCycle();
        }, delayMs);
    };

    const nextPollIntervalMs = () => {
        for (const entry of entries.values()) {
            if (entryNeedsPolling(entry) && isRetrievingTask(entry.latest)) {
                return retrievingPollIntervalMs;
            }
        }
        return pollIntervalMs;
    };

    const scheduleImmediateFlush = () => {
        if (pollInFlight) {
            repollRequested = true;
            return;
        }
        clearPollTimer();
        if (flushScheduled) return;
        flushScheduled = true;
        queueMicrotask(() => {
            flushScheduled = false;
            void runPollCycle();
        });
    };

    const pumpHydrateQueue = () => {
        while (activeHydrations < hydrateConcurrency && hydrateQueue.length > 0) {
            const id = hydrateQueue.shift()!;
            hydrateQueuedSet.delete(id);
            const entry = entries.get(id);
            if (!entry || entry.listeners.size === 0 || !entry.hydrating || entry.hydrateController) continue;
            const controller = new AbortController();
            entry.hydrateController = controller;
            activeHydrations += 1;
            void dependencies
                .queryTask(id, { signal: controller.signal })
                .then((fullTask) => {
                    if (controller.signal.aborted || entry.listeners.size === 0) return;
                    entry.hydrating = false;
                    publishEntry(id, entry, fullTask, true);
                })
                .catch((error) => {
                    if (controller.signal.aborted) return;
                    entry.hydrating = false;
                    console.warn("生成任务完整结果补查失败，将在下一轮批量观察重试", { taskId: id, error });
                    scheduleNextPoll(nextPollIntervalMs());
                })
                .finally(() => {
                    if (entry.hydrateController === controller) entry.hydrateController = undefined;
                    activeHydrations -= 1;
                    pumpHydrateQueue();
                });
        }
    };

    const enqueueHydration = (id: string, entry: Entry) => {
        if (entry.hydrating || hydrateQueuedSet.has(id)) return;
        entry.hydrating = true;
        hydrateQueuedSet.add(id);
        hydrateQueue.push(id);
        pumpHydrateQueue();
    };

    const runPollCycle = async () => {
        if (pollInFlight) return;
        const ids = activePollIds();
        if (ids.length === 0) return;
        clearPollTimer();
        pollInFlight = true;
        repollRequested = false;
        const controller = new AbortController();
        pollController = controller;
        let failed = false;

        try {
            const fetched = new Map<string, GenerationTask>();
            for (let offset = 0; offset < ids.length; offset += batchSize) {
                if (controller.signal.aborted) return;
                const chunk = ids.slice(offset, offset + batchSize);
                const rows = await dependencies.queryTasksBatch(chunk, { signal: controller.signal });
                if (controller.signal.aborted) return;
                for (const row of rows) {
                    if (row?.id) fetched.set(row.id, row);
                }
            }
            if (controller.signal.aborted) return;
            consecutiveBatchErrors = 0;

            for (const id of ids) {
                const entry = entries.get(id);
                if (!entry || entry.listeners.size === 0) continue;
                const row = fetched.get(id);
                if (!row) {
                    entry.missingCount += 1;
                    if (entry.missingCount >= MAX_MISSING_BATCH_POLLS) {
                        clearDelivery(id, entry);
                    }
                    continue;
                }
                if (isSettledForSubscription(row) && needsFullTaskHydration(row)) {
                    if (!entry.hadObservation) {
                        entry.hadObservation = true;
                        entry.startedReady = true;
                    }
                    enqueueHydration(id, entry);
                    continue;
                }
                publishEntry(id, entry, row);
            }
        } catch (error) {
            if (controller.signal.aborted) return;
            failed = true;
            consecutiveBatchErrors += 1;
            console.warn("批量观察生成任务中断，将按退避策略重试", {
                taskCount: ids.length,
                attempt: consecutiveBatchErrors,
                error,
            });
        } finally {
            if (pollController === controller) pollController = undefined;
            pollInFlight = false;
            const remaining = activePollIds();
            if (remaining.length === 0) {
                consecutiveBatchErrors = 0;
                return;
            }
            if (failed) {
                const delayMs = computeRetryDelay(consecutiveBatchErrors, baseRetryDelayMs, maxRetryDelayMs, jitterRandom);
                scheduleNextPoll(delayMs);
            } else if (repollRequested && hasUnobservedActiveEntry()) {
                repollRequested = false;
                scheduleImmediateFlush();
            } else {
                scheduleNextPoll(nextPollIntervalMs());
            }
        }
    };

    return {
        subscribe(ids: readonly string[], listener: (task: GenerationTask) => void) {
            const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
            let hasNewUnobserved = false;
            let hasAnyPollable = false;
            for (const id of uniqueIds) {
                const entry =
                    entries.get(id) ?? {
                        listeners: new Set<(task: GenerationTask) => void>(),
                        hadObservation: false,
                        startedReady: false,
                        completedNotified: false,
                        publishedDelivery: false,
                        hydrating: false,
                        missingCount: 0,
                    };
                entries.set(id, entry);
                entry.listeners.add(listener);
                entry.missingCount = 0;
                if (entry.latest) {
                    listener(entry.latest);
                }
                if (entryNeedsPolling(entry)) {
                    hasAnyPollable = true;
                    if (!entry.hadObservation) {
                        hasNewUnobserved = true;
                    }
                }
            }
            if (hasNewUnobserved) {
                consecutiveBatchErrors = 0;
                scheduleImmediateFlush();
            } else if (hasAnyPollable) {
                scheduleNextPoll(nextPollIntervalMs());
            }
            return () => {
                for (const id of uniqueIds) {
                    const entry = entries.get(id);
                    if (!entry) continue;
                    entry.listeners.delete(listener);
                    if (entry.listeners.size === 0) {
                        // 留出一个微任务窗口，让同一轮页面切换/刷新的无缝重连复用在途观察；真卸载时立即停止后台轮询。
                        queueMicrotask(() => {
                            if (entry.listeners.size > 0) return;
                            clearDelivery(id, entry);
                            entry.hydrateController?.abort();
                            entry.hydrateController = undefined;
                            entry.hydrating = false;
                            hydrateQueuedSet.delete(id);
                            entries.delete(id);
                            if (activePollIds().length === 0) {
                                clearPollTimer();
                                pollController?.abort();
                                pollController = undefined;
                                consecutiveBatchErrors = 0;
                            }
                        });
                    }
                }
            };
        },
    };
}

export function createGenerationTaskSubscriptionService(dependencies: GenerationTaskSubscriptionDependencies) {
    if (dependencies.queryTasksBatch) {
        return createBatchedTaskSubscriptionService({
            ...dependencies,
            queryTasksBatch: dependencies.queryTasksBatch,
        });
    }
    return createLegacyTaskSubscriptionService(dependencies);
}
