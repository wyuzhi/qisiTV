import { expect, test } from "bun:test";
import { runCanvasGenerationTaskToConsumer } from "@/lib/canvas/canvas-project-generation";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import type { GenerationTask } from "@/services/api/task-center";
import { createCanvasPageUiStore } from "@/stores/canvas/use-canvas-page-ui-store";
import { defaultConfig, createModelChannel } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { executeVideoGeneration } from "@/pages/canvas/canvas-media-generation-executors";

const input = { projectId: "video-barrier-canvas", nodeId: "video-result", mode: "video" as const, prompt: "test", config: {} as never };

test("video submission waits for its target to be saved", async () => {
    const events: string[] = [];
    let release!: () => void;
    const pendingSave = new Promise<void>((resolve) => { release = resolve; });
    const stopAtSubmission = new Error("controlled submission boundary");
    const running = runCanvasGenerationTaskToConsumer({ ...input, clientOperationId: "video-save-wait" }, {
        prepareTarget: async () => { events.push("save"); await pendingSave; events.push("saved"); },
        bindTask: () => undefined,
        consumeTask: async () => undefined,
        runTask: async () => { events.push("submit"); throw stopAtSubmission; },
    }).catch((error: unknown) => error);
    try {
        await Promise.resolve();
        expect(events).toEqual(["save"]);
    } finally {
        release();
        expect(await running).toBe(stopAtSubmission);
    }
    expect(events).toEqual(["save", "saved", "submit"]);
});

test("a rejected video target save prevents task submission", async () => {
    const saveFailure = new Error("controlled target save failure");
    let submissions = 0;
    await expect(runCanvasGenerationTaskToConsumer({ ...input, clientOperationId: "video-save-rejected" }, {
        prepareTarget: async () => { throw saveFailure; },
        bindTask: () => undefined,
        consumeTask: async () => undefined,
        runTask: async () => { submissions++; throw new Error("unexpected submission"); },
    })).rejects.toBe(saveFailure);
    expect(submissions).toBe(0);
});

test.each([3, 5, 15])("a batch of %i videos sends single-video requests and isolates partial failures", async (count) => {
    const source: CanvasNodeData = {
        id: "video-source", type: CanvasNodeType.Video, title: "原视频",
        position: { x: 0, y: 0 }, width: 320, height: 180,
        metadata: { content: "asset://existing-video", status: "success", count },
    };
    const edges = [{ id: "ref-edge", fromNodeId: "ref-image", toNodeId: source.id }];
    const nodesRef = { current: [source] };
    let connections: CanvasConnection[] = edges;
    let targetIds: string[] = [];
    const requests: Array<{ nodeId: string; operationId?: string; count?: string; prompt?: string }> = [];
    const model = "seedance-2.0-fast";
    const channel = createModelChannel({
        id: "fixture",
        baseUrl: "https://example.test/v1",
        apiKey: "fixture",
        models: [model],
        modelProfiles: [{ model, capability: "video", protocol: "newapi" }],
    });
    const prompt = "Ocean waves";
    const errors: string[] = [];

    const completed = await executeVideoGeneration({
        pageUi: createCanvasPageUiStore(),
        projectId: "video-batch-test",
        nodeId: source.id, sourceNode: source,
        canvasNodes: nodesRef.current, canvasConnections: edges, nodesRef,
        videoBatchCount: count,
        generationConfig: { ...defaultConfig, model: `fixture::${model}`, channels: [channel], count: String(count), size: "16:9" },
        generationContext: {
            prompt, referenceImages: [], referenceVideos: [], referenceAudios: [], characterReferences: [],
            resolvedCharacterVersions: [], resolvedCharacterVoices: [], textCount: 1, imageCount: 0, videoCount: 0, audioCount: 0,
        },
        prompt, effectivePrompt: prompt,
        controller: new AbortController(),
        clientOperationId: "video-batch",
        editingTextNode: false, skillMetadata: {}, styleMetadata: {},
        setNodes: (update) => { nodesRef.current = typeof update === "function" ? update(nodesRef.current) : update; },
        setConnections: (update) => { connections = typeof update === "function" ? update(connections) : update; },
        startGenerationRequest: (_id, _origin, _running, controller) => controller ?? new AbortController(),
        finishGenerationRequest: () => undefined,
        registerPendingNodeIds: (ids) => { targetIds = ids; },
        bindGenerationTask: () => undefined,
        applyGenerationTaskResult: async (id) => {
            nodesRef.current = nodesRef.current.map((node) => node.id === id
                ? { ...node, metadata: { ...node.metadata, status: "success", content: `asset://${id}` } }
                : node);
        },
        showError: (message) => { errors.push(message); },
    }, {}, async (options, taskConsumer) => {
        const created = await prepareBackendGenerationTask(options);
        requests.push({ nodeId: options.nodeId, operationId: options.clientOperationId, count: created.input?.config.count, prompt: created.prompt });
        if (options.clientOperationId === "video-batch:1") throw new Error("第二条任务失败");
        const task: GenerationTask = { id: options.nodeId, type: "canvas_video", status: "succeeded", prompt, attempts: 1, createdAt: "", updatedAt: "" };
        taskConsumer.bindTask(task);
        await taskConsumer.consumeTask(task);
    });

    expect(requests, nodesRef.current.map((node) => node.metadata?.errorDetails).join("\n")).toEqual(
        targetIds.map((nodeId, index) => ({ nodeId, operationId: `video-batch:${index}`, count: "1", prompt })),
    );
    expect(completed).toBe(true);
    expect(new Set(targetIds).size).toBe(count);
    expect(nodesRef.current[0]).toEqual(source);
    expect(nodesRef.current.slice(1).map((node) => node.metadata?.status)).toEqual(targetIds.map((_, index) => index === 1 ? "error" : "success"));
    expect(connections.filter((edge) => targetIds.includes(edge.toNodeId)).map((edge) => edge.fromNodeId)).toEqual(targetIds.map(() => "ref-image"));
    expect(errors).toHaveLength(1);
});

test.each(["single", "batch", "admission"] as const)("cancelling a pending %s video submission only settles the targeted outputs", async (scope) => {
    const source: CanvasNodeData = {
        id: "empty-video", type: CanvasNodeType.Video, title: "视频",
        position: { x: 0, y: 0 }, width: 320, height: 180, metadata: {},
    };
    const nodesRef = { current: [source] };
    const controller = new AbortController();
    const requests = new Map([[source.id, controller]]);
    const entered = Promise.withResolvers<void>();
    const finishOtherTasks = Promise.withResolvers<void>();
    const referenceSignals: AbortSignal[] = [];
    const settledTargetIds: string[] = [];
    const deferredStateUpdates: Array<(current: CanvasNodeData[]) => CanvasNodeData[]> = [];
    let submitted = 0;
    const running = executeVideoGeneration({
        pageUi: createCanvasPageUiStore(),
        projectId: "video-batch-cancellation",
        nodeId: source.id, sourceNode: source,
        canvasNodes: nodesRef.current, canvasConnections: [], nodesRef,
        videoBatchCount: 3, generationConfig: { ...defaultConfig, size: "16:9" },
        generationContext: {
            prompt: "Waves", referenceImages: [], referenceVideos: [], referenceAudios: [], characterReferences: [],
            resolvedCharacterVersions: [], resolvedCharacterVoices: [], textCount: 1, imageCount: 0, videoCount: 0, audioCount: 0,
        },
        prompt: "Waves", effectivePrompt: "Waves",
        controller, editingTextNode: false, skillMetadata: {}, styleMetadata: {},
        resolveReferenceLinks: async (_references, signal) => {
            if (signal) referenceSignals.push(signal);
            await finishOtherTasks.promise;
            signal?.throwIfAborted();
            return { image: "https://example.test/image.png" };
        },
        setNodes: (update) => {
            if (typeof update === "function") deferredStateUpdates.push(update);
            else nodesRef.current = update;
        },
        setConnections: () => undefined,
        startGenerationRequest: (id, _origin, _running, target = new AbortController()) => {
            const previous = requests.get(id);
            if (previous !== target) previous?.abort();
            requests.set(id, target);
            return target;
        },
        finishGenerationRequest: (id, target) => { if (requests.get(id) === target) requests.delete(id); },
        registerPendingNodeIds: () => undefined,
        onTargetSettled: (id) => { settledTargetIds.push(id); },
        bindGenerationTask: () => undefined,
        applyGenerationTaskResult: async (id) => {
            nodesRef.current = nodesRef.current.map((node) => node.id === id
                ? { ...node, metadata: { ...node.metadata, status: "success", content: "asset://video" } }
                : node);
        },
        showError: (message) => { throw new Error(message); },
    }, {}, async (options, taskConsumer) => {
        if (scope === "admission" && options.nodeId === source.id) {
            taskConsumer.onSubmission?.({ taskClientOperationId: "pending-admission", generationSubmissionState: "submitting", taskStage: "正在提交生成任务" });
        }
        const links = options.resolveReferenceLinks?.([{ key: "image", label: "参考图片 1" }], options.signal);
        if (++submitted === 3) entered.resolve();
        await links;
        options.signal?.throwIfAborted();
        await taskConsumer.consumeTask({ id: options.nodeId, type: "canvas_video", status: "succeeded", prompt: "Waves", attempts: 1, createdAt: "", updatedAt: "" });
    });

    await entered.promise;
    if (scope === "batch") controller.abort();
    else requests.get(source.id)!.abort();
    expect(referenceSignals).toHaveLength(3);
    expect(referenceSignals.map((signal) => signal.aborted)).toEqual(Array(3).fill(scope === "batch"));
    finishOtherTasks.resolve();

    expect(await running).toBe(scope !== "batch");
    expect(requests.size).toBe(0);
    expect(settledTargetIds).toHaveLength(3);
    expect(nodesRef.current.map((node) => node.metadata?.status)).toEqual(scope === "batch"
        ? ["idle", "idle", "idle"]
        : [scope === "admission" ? "error" : "idle", "success", "success"]);
    if (scope === "admission") expect(nodesRef.current[0].metadata).toMatchObject({
        taskClientOperationId: "pending-admission", generationSubmissionState: "unknown",
    });
    expect(deferredStateUpdates.length).toBeGreaterThan(0);
});
