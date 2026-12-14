import { expect, test, spyOn } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { rebaseCanvasDocumentThreeWay, settleInFlightGenerationOverlay } from "../src/lib/canvas/canvas-document-rebase";
import { canCanvasNodeAcceptGenerationTask } from "../src/lib/canvas/canvas-generation-task-identity";
import * as canvasProjectGeneration from "../src/lib/canvas/canvas-project-generation";
import { canvasGenerationTaskNodes } from "../src/pages/canvas/canvas-generation-failure";
import { useCanvasGenerationRetry } from "../src/pages/canvas/use-canvas-generation-retry";
import type { GenerationTask } from "../src/services/api/task-center";
import * as canvasVideoRetry from "../src/services/canvas-video-retry";
import { useCanvasStore, type CanvasProject } from "../src/stores/canvas/use-canvas-store";
import { defaultConfig } from "../src/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

test("retrying a failed video node syncs loading state to store and nodesRef before submission so rebase cannot revert it to old error taskId", async () => {
    const projectId = "project-retry-store-sync-test";
    const readyChannel = {
        ...defaultConfig.channels[0]!,
        id: "beeftv",
        pinned: true,
        baseUrl: "https://beeftv.cn/v1",
        apiKey: "test-key",
        hasApiKey: true,
        models: ["happywan"],
    };
    const buildConfigSpy = spyOn(canvasProjectGeneration, "buildGenerationConfig").mockReturnValue({
        ...defaultConfig,
        model: "beeftv::happywan",
        videoModel: "beeftv::happywan",
        baseUrl: "https://beeftv.cn/v1",
        apiKey: "test-key",
        channels: [readyChannel],
    });
    const storedRetrySpy = spyOn(canvasVideoRetry, "retryStoredCanvasVideo").mockRejectedValue(
        new Error("账户余额不足，请充值后重试。"),
    );

    const failedVideoNode: CanvasNodeData = {
        id: "video-copy-1",
        type: CanvasNodeType.Video,
        title: "视频_copy1",
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: {
            status: "error",
            taskId: "task-old-5108b4a2",
            taskClientOperationId: "canvas:old-op",
            taskStatus: "failed",
            prompt: "雨中的山林，白兰花从枝头落下",
            errorDetails: "账户余额不足，请充值后重试。",
            taskOutcome: { phase: "failed", regenerate: "allowed", reason: "not_charged" },
        },
    };
    const initialProject: CanvasProject = {
        id: projectId,
        revision: 122,
        title: "测试画布",
        createdAt: "2026-12-11T16:00:00.000Z",
        updatedAt: "2026-12-11T16:26:18.000Z",
        nodes: [failedVideoNode],
        connections: [],
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "grid",
        showImageInfo: false,
        viewport: { x: 0, y: 0, k: 1 },
        directorScenes: [],
    };
    const previousProjects = useCanvasStore.getState().projects;
    useCanvasStore.setState({ projects: [initialProject] });

    // Simulate React 19 async state batching: functional updaters queue until commit,
    // while array updates update nodesRef synchronously (mirroring useCanvasNodeState).
    let committedNodes = [failedVideoNode];
    const queuedUpdaters: Array<Parameters<typeof setNodes>[0]> = [];
    const nodesRef = { current: committedNodes };
    const setNodes = (value: CanvasNodeData[] | ((prev: CanvasNodeData[]) => CanvasNodeData[])) => {
        if (typeof value === "function") {
            queuedUpdaters.push(value);
        } else {
            nodesRef.current = value;
            committedNodes = value;
        }
    };
    const flushReactQueue = () => {
        while (queuedUpdaters.length) {
            const next = queuedUpdaters.shift()!;
            committedNodes = typeof next === "function" ? next(committedNodes) : next;
            nodesRef.current = committedNodes;
        }
    };

    const appliedTasks: GenerationTask[] = [];
    const realRunConsumer = canvasProjectGeneration.runCanvasGenerationTaskToConsumer;
    const consumerSpy = spyOn(canvasProjectGeneration, "runCanvasGenerationTaskToConsumer").mockImplementation((input, deps) => {
        // Before React flushes any queued functional setNodes, store and nodesRef must ALREADY be in loading state with old taskId cleared.
        const storedBeforeSubmit = useCanvasStore.getState().openProject(projectId)?.nodes.find((n) => n.id === failedVideoNode.id);
        expect(storedBeforeSubmit?.metadata?.status).toBe("loading");
        expect(storedBeforeSubmit?.metadata?.taskId).toBeUndefined();
        expect(storedBeforeSubmit?.metadata?.errorDetails).toBeUndefined();
        expect(storedBeforeSubmit?.metadata?.taskClientOperationId).toBe(input.clientOperationId);

        const refBeforeSubmit = nodesRef.current.find((n) => n.id === failedVideoNode.id);
        expect(refBeforeSubmit?.metadata?.status).toBe("loading");
        expect(refBeforeSubmit?.metadata?.taskId).toBeUndefined();
        expect(refBeforeSubmit?.metadata?.taskClientOperationId).toBe(input.clientOperationId);

        return realRunConsumer(input, {
            ...deps,
            prepareTarget: async (targetInput) => {
                // Simulate persistCanvasGenerationTarget reading from useCanvasStore before POST /tasks.
                const stored = useCanvasStore.getState().openProject(targetInput.projectId)!;
                const persistedNode = stored.nodes.find((n) => n.id === targetInput.nodeId);
                expect(persistedNode?.metadata?.status).toBe("loading");
                expect(persistedNode?.metadata?.taskId).toBeUndefined();
                expect(persistedNode?.metadata?.taskClientOperationId).toBe(targetInput.clientOperationId);

                // Simulate editor autosave reconciling queued local state against store snapshot.
                flushReactQueue();
                const settled = settleInFlightGenerationOverlay({
                    base: initialProject,
                    local: { ...initialProject, nodes: nodesRef.current },
                    remote: stored,
                });
                const rebased = rebaseCanvasDocumentThreeWay({
                    base: initialProject,
                    local: settled,
                    remote: stored,
                });
                expect(rebased.conflict).toBe(false);
                const mergedNode = rebased.project.nodes.find((n) => n.id === targetInput.nodeId);
                expect(mergedNode?.metadata?.status).toBe("loading");
                expect(mergedNode?.metadata?.taskId).toBeUndefined();
            },
            runTask: async (runInput) => {
                const runningTask: GenerationTask = {
                    id: "task-new-fde77c45",
                    clientOperationId: runInput.clientOperationId,
                    projectId,
                    type: "canvas_video",
                    status: "running",
                    stage: "视频生成中",
                    prompt: runInput.prompt,
                    model: "beeftv::happywan",
                    attempts: 1,
                    createdAt: "2026-12-11T16:28:13.870Z",
                    updatedAt: "2026-12-11T16:28:14.000Z",
                };
                runInput.onTaskCreated?.(runningTask);

                // Node MUST accept the new taskId (not be locked on task-old-5108b4a2).
                const boundAfterCreate = nodesRef.current.find((n) => n.id === failedVideoNode.id);
                expect(boundAfterCreate?.metadata?.status).toBe("loading");
                expect(boundAfterCreate?.metadata?.taskId).toBe("task-new-fde77c45");
                expect(canCanvasNodeAcceptGenerationTask(boundAfterCreate, runningTask)).toBe(true);

                const succeededTask: GenerationTask = {
                    ...runningTask,
                    status: "succeeded",
                    stage: "任务完成",
                    progress: 100,
                };
                runInput.onTaskCreated?.(succeededTask);
                return { task: succeededTask, text: "" } as unknown as Awaited<ReturnType<typeof canvasProjectGeneration.runBackendCanvasGenerationTask>>;
            },
        });
    });

    let retry!: ReturnType<typeof useCanvasGenerationRetry>;
    function Harness() {
        retry = useCanvasGenerationRetry({
            projectId,
            addedSkills: [],
            assets: [],
            nodesRef,
            connectionsRef: { current: [] },
            setNodes,
            setRunningNodeId: () => {},
            startGenerationRequest: () => new AbortController(),
            finishGenerationRequest: () => {},
            bindGenerationTask: (targetNodeId, task) => {
                const next = canvasGenerationTaskNodes(nodesRef.current, targetNodeId, task);
                if (next === nodesRef.current) return;
                useCanvasStore.getState().updateProject(projectId, { nodes: next });
                nodesRef.current = next;
                committedNodes = next;
            },
            applyGenerationTaskResult: async (targetNodeId, task) => {
                const live = nodesRef.current.find((n) => n.id === targetNodeId);
                expect(canCanvasNodeAcceptGenerationTask(live, task)).toBe(true);
                appliedTasks.push(task);
            },
            regenerateImageBatch: async () => {},
        });
        return null;
    }

    try {
        renderToStaticMarkup(createElement(Harness));
        await retry(failedVideoNode);
        expect(appliedTasks).toHaveLength(1);
        expect(appliedTasks[0]?.id).toBe("task-new-fde77c45");
        const finalStoreNode = useCanvasStore.getState().openProject(projectId)?.nodes.find((n) => n.id === failedVideoNode.id);
        expect(finalStoreNode?.metadata?.taskId).toBe("task-new-fde77c45");
    } finally {
        buildConfigSpy.mockRestore();
        storedRetrySpy.mockRestore();
        consumerSpy.mockRestore();
        useCanvasStore.setState({ projects: previousProjects });
    }
});
