import { describe, expect, test } from "bun:test";

import {
    canUseNativeTimelineRender,
    executeTimelineRender,
} from "@/components/canvas/canvas-timeline-export";
import {
    applyOutputPreset,
    getOutputPresetKey,
    resolveEffectiveOutputOptions,
} from "@/lib/timeline/timeline-output-presets";
import { getActiveUserScope, setActiveUserScope } from "@/lib/user-scope";
import { apiClient } from "@/services/api/request";
import { beginLocalExecutorSession, runOwnedTimelineRender } from "@/services/local-executor-session";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { TimelineProject } from "@/types/timeline";

function envelope(data: unknown) {
    return { data: { code: 0, data, msg: "" }, status: 200, statusText: "OK", headers: {}, config: {} as never };
}

async function withAdapter<T>(adapter: NonNullable<typeof apiClient.defaults.adapter>, run: () => Promise<T>) {
    const previous = apiClient.defaults.adapter;
    apiClient.defaults.adapter = adapter;
    try {
        return await run();
    } finally {
        apiClient.defaults.adapter = previous;
    }
}

describe("timeline output presets and native render eligibility", () => {
    test("output preset helpers round-trip auto, 16:9, 9:16, 1:1 and auto-resolve first visual node size", () => {
        expect(getOutputPresetKey(undefined)).toBe("auto");
        const portrait = applyOutputPreset({ fps: 24, burnSubtitles: false }, "9:16");
        expect(portrait).toEqual({ width: 1080, height: 1920, fps: 24, burnSubtitles: false });
        expect(getOutputPresetKey(portrait)).toBe("9:16");

        const square = applyOutputPreset(portrait, "1:1");
        expect(square).toEqual({ width: 1080, height: 1080, fps: 24, burnSubtitles: false });
        expect(getOutputPresetKey(square)).toBe("1:1");

        const auto = applyOutputPreset(square, "auto");
        expect(auto).toEqual({ fps: 24, burnSubtitles: false });
        expect(getOutputPresetKey(auto)).toBe("auto");

        const nodes: CanvasNodeData[] = [{
            id: "node-portrait",
            type: CanvasNodeType.Video,
            title: "竖屏源",
            position: { x: 0, y: 0 },
            width: 300,
            height: 500,
            metadata: { storageKey: "resource:res-p", naturalWidth: 721, naturalHeight: 1281 },
        }];
        const draft: TimelineProject = {
            version: 2,
            durationMs: 3000,
            tracks: [{ id: "v1", kind: "video", label: "视频 1", order: 0 }],
            clips: [{ id: "c1", kind: "video", nodeId: "node-portrait", trackId: "v1", startMs: 0, durationMs: 3000 }],
            output: auto,
        };
        expect(resolveEffectiveOutputOptions(draft, nodes)).toEqual({
            width: 720,
            height: 1280,
            fps: 24,
            burnSubtitles: false,
        });
    });

    test("canUseNativeTimelineRender accepts owned canvas nodes & resource directMedia, rejects inline data URLs", () => {
        const nodes: CanvasNodeData[] = [{
            id: "n-video",
            type: CanvasNodeType.Video,
            title: "视频",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { storageKey: "resource:res-v1" },
        }];
        const nodeOnlyDraft: TimelineProject = {
            version: 2,
            durationMs: 2000,
            tracks: [{ id: "v1", kind: "video", label: "视频 1", order: 0 }],
            clips: [{ id: "c1", kind: "video", nodeId: "n-video", trackId: "v1", startMs: 0, durationMs: 2000 }],
        };
        expect(canUseNativeTimelineRender("canvas-1", nodeOnlyDraft, nodes)).toBe(true);
        expect(canUseNativeTimelineRender("", nodeOnlyDraft, nodes)).toBe(false);

        const directResourceDraft: TimelineProject = {
            version: 2,
            durationMs: 3000,
            tracks: [{ id: "v1", kind: "video", label: "视频 1", order: 0 }],
            clips: [{
                id: "c-img",
                kind: "image",
                nodeId: "timeline-media-img-1",
                trackId: "v1",
                startMs: 0,
                durationMs: 3000,
                directMedia: { id: "img-1", kind: "image", title: "封面", storageKey: "resource:res-img-1", mimeType: "image/png" },
            }],
        };
        expect(canUseNativeTimelineRender("canvas-empty", directResourceDraft, [])).toBe(true);

        const dataUrlDraft: TimelineProject = {
            ...directResourceDraft,
            clips: [{
                id: "c-data",
                kind: "video",
                nodeId: "data-only",
                trackId: "v1",
                startMs: 0,
                durationMs: 2000,
                directMedia: { id: "d1", kind: "video", title: "inline", content: "data:video/mp4;base64,AA==" },
            }],
        };
        expect(canUseNativeTimelineRender("canvas-1", dataUrlDraft, [])).toBe(false);

        const hiddenDataUrlDraft: TimelineProject = {
            version: 2,
            durationMs: 3000,
            tracks: [
                { id: "v1", kind: "video", label: "视频 1", order: 0 },
                { id: "v2", kind: "video", label: "隐藏轨", order: 1, visible: false },
            ],
            clips: [
                { id: "c1", kind: "video", nodeId: "n-video", trackId: "v1", startMs: 0, durationMs: 2000 },
                {
                    id: "c-hidden-inline",
                    kind: "video",
                    nodeId: "inline-hidden",
                    trackId: "v2",
                    startMs: 0,
                    durationMs: 2000,
                    directMedia: { id: "d2", kind: "video", title: "hidden", content: "data:video/mp4;base64,AA==" },
                },
            ],
        };
        expect(canUseNativeTimelineRender("canvas-1", hiddenDataUrlDraft, nodes)).toBe(false);
    });

    test("executeTimelineRender requires backend-owned media resources instead of browser WASM", async () => {
        const inlineDraft: TimelineProject = {
            version: 2,
            durationMs: 2000,
            tracks: [{ id: "v1", kind: "video", label: "视频 1", order: 0 }],
            clips: [{
                id: "c-inline",
                kind: "video",
                nodeId: "inline-1",
                trackId: "v1",
                startMs: 0,
                durationMs: 2000,
                directMedia: { id: "d1", kind: "video", title: "inline", content: "data:video/mp4;base64,AA==" },
            }],
        };
        await expect(executeTimelineRender({
            projectId: "canvas-1",
            draft: inlineDraft,
            nodes: [],
            controller: new AbortController(),
            onProgress: () => {},
        })).rejects.toThrow("本地 FFmpeg 渲染引擎");
    });

    test("runOwnedTimelineRender forwards options and resolves canonical task outputs resourceId", async () => {
        const previousScope = getActiveUserScope();
        setActiveUserScope("owner-render");
        let capturedBody: Record<string, unknown> | undefined;
        try {
            await withAdapter(async (config) => {
                const doneTask = {
                    id: "task-native-9x16",
                    type: "timeline_render",
                    status: "succeeded",
                    prompt: "时间线渲染",
                    attempts: 1,
                    createdAt: "2026-11-28T00:00:00.000Z",
                    updatedAt: "2026-11-28T00:00:00.000Z",
                    resultJson: JSON.stringify({ fileName: "timeline-render.mp4", durationMs: 4000 }),
                    outputs: [{ outputIndex: 0, mediaType: "video", resourceId: "res-output-9x16" }],
                };
                if (config.url === "/timeline/renders") {
                    capturedBody = typeof config.data === "string" ? JSON.parse(config.data) : config.data;
                    return envelope(doneTask);
                }
                if (config.url === "/tasks/task-native-9x16") {
                    return envelope(doneTask);
                }
                throw new Error(`unexpected ${config.url}`);
            }, async () => {
                const session = beginLocalExecutorSession("canvas-9x16", {
                    controller: new AbortController(),
                    getLiveProjectId: () => "canvas-9x16",
                });
                const { result } = await runOwnedTimelineRender({
                    session,
                    projectId: "canvas-9x16",
                    timeline: { version: 2, tracks: [], clips: [], durationMs: 4000 },
                    options: { width: 1080, height: 1920, fps: 24, burnSubtitles: false },
                    clientOperationId: "op-9x16",
                    intervalMs: 1,
                    timeoutMs: 1000,
                });
                expect(result.resourceId).toBe("res-output-9x16");
                expect(capturedBody?.projectId).toBe("canvas-9x16");
                expect(capturedBody?.options).toEqual({ width: 1080, height: 1920, fps: 24, burnSubtitles: false });
            });
        } finally {
            setActiveUserScope(previousScope);
        }
    });

    test("runOwnedTimelineRender cancels newly created task if session aborts during create", async () => {
        const previousScope = getActiveUserScope();
        setActiveUserScope("owner-abort");
        const cancelledPaths: string[] = [];
        let markCancelled!: () => void;
        const cancelObserved = new Promise<void>((resolve) => {
            markCancelled = resolve;
        });
        let liveProjectId = "canvas-abort";
        const controller = new AbortController();
        try {
            await withAdapter(async (config) => {
                if (config.url === "/timeline/renders") {
                    liveProjectId = "canvas-other";
                    return envelope({
                        id: "task-abort-window",
                        type: "timeline_render",
                        status: "queued",
                        prompt: "时间线渲染",
                        attempts: 0,
                        createdAt: "2026-11-28T00:00:00.000Z",
                        updatedAt: "2026-11-28T00:00:00.000Z",
                    });
                }
                if (config.url === "/tasks/task-abort-window/cancel") {
                    cancelledPaths.push(config.url);
                    markCancelled();
                    return envelope({ id: "task-abort-window", status: "cancelled" });
                }
                throw new Error(`unexpected ${config.url}`);
            }, async () => {
                const session = beginLocalExecutorSession("canvas-abort", {
                    controller,
                    getLiveProjectId: () => liveProjectId,
                });
                let createdCalled = false;
                await expect(runOwnedTimelineRender({
                    session,
                    projectId: "canvas-abort",
                    timeline: { version: 2, tracks: [], clips: [], durationMs: 2000 },
                    clientOperationId: "op-abort",
                    onCreated: () => {
                        createdCalled = true;
                    },
                })).rejects.toMatchObject({ name: "AbortError" });
                await cancelObserved;
                expect(createdCalled).toBe(false);
                expect(cancelledPaths).toEqual(["/tasks/task-abort-window/cancel"]);
            });
        } finally {
            setActiveUserScope(previousScope);
        }
    });
});
