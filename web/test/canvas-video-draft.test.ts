import { expect, test } from "bun:test";
import {
    buildDraftToFinalConfirmSpec,
    canConvertCanvasVideoDraft,
    resolveCanvasVideoDraftSeconds,
    resolveCanvasVideoDraftSource,
} from "@/lib/canvas/canvas-video-draft";
import { draftToFinalCostTarget } from "@/lib/generation-cost-estimate";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { GenerationTask } from "@/services/api/task-center";

const node: CanvasNodeData = {
    id: "draft-node", type: CanvasNodeType.Video, title: "既有样片", position: { x: 0, y: 0 }, width: 640, height: 360,
    metadata: { draft: "true", status: "success", storageKey: "resource:draft", taskId: "local-task", model: "beeftv::seedance-2.5", seconds: "4" },
};
const task: GenerationTask = {
    id: "local-task", projectId: "canvas", type: "canvas_video", status: "succeeded",
    model: "beeftv::seedance-2.5", providerRequestId: "remote-draft", prompt: "", attempts: 1, createdAt: "", updatedAt: "",
};

test("a completed stored draft exposes conversion and recovers its original remote reference", async () => {
    expect(canConvertCanvasVideoDraft(node)).toBe(true);
    const calls: string[] = [];
    const source = await resolveCanvasVideoDraftSource(node, "canvas", async (id) => {
        calls.push(id);
        return task;
    });
    expect(calls).toEqual(["local-task"]);
    expect(source).toEqual({ providerRequestId: "remote-draft", model: task.model });
});

test("conversion cannot use a foreign, unfinished or mismatched task", async () => {
    for (const invalid of [{ ...task, projectId: "foreign" }, { ...task, id: "other" }, { ...task, status: "running" as const }]) {
        expect(await resolveCanvasVideoDraftSource(node, "canvas", async () => invalid)).toBeUndefined();
    }
    expect(canConvertCanvasVideoDraft({ ...node, metadata: { ...node.metadata, draft: "false" } })).toBe(false);
});

test("draftToFinalCostTarget builds 1080p estimate payload and falls back to durationMs", () => {
    expect(draftToFinalCostTarget(node)).toEqual({
        modelKey: "beeftv::seedance-2.5",
        kind: "video",
        parameters: { vquality: "1080p", seconds: "4", count: "1" },
        referenceImages: 0,
        referenceVideos: 0,
    });

    const durationOnlyNode: CanvasNodeData = {
        ...node,
        metadata: { ...node.metadata, seconds: undefined, durationMs: 5_200, model: undefined },
    };
    expect(resolveCanvasVideoDraftSeconds(durationOnlyNode)).toBe("5");
    expect(draftToFinalCostTarget(durationOnlyNode)).toBeNull();
    expect(draftToFinalCostTarget(durationOnlyNode, "beeftv::seedance-2.5")).toEqual({
        modelKey: "beeftv::seedance-2.5",
        kind: "video",
        parameters: { vquality: "1080p", seconds: "5", count: "1" },
        referenceImages: 0,
        referenceVideos: 0,
    });
    const unknownDurationNode: CanvasNodeData = {
        ...node,
        metadata: { ...node.metadata, seconds: "-1", durationMs: undefined },
    };
    expect(resolveCanvasVideoDraftSeconds(unknownDurationNode)).toBeUndefined();
    expect(draftToFinalCostTarget(unknownDurationNode)).toEqual({
        modelKey: "beeftv::seedance-2.5",
        kind: "video",
        parameters: { vquality: "1080p", seconds: "0", count: "1" },
        referenceImages: 0,
        referenceVideos: 0,
    });
    expect(draftToFinalCostTarget({ ...node, metadata: { ...node.metadata, draft: "false" } })).toBeNull();
});

test("buildDraftToFinalConfirmSpec shows model, 1080P note, and live cost summary", () => {
    const spec = buildDraftToFinalConfirmSpec({
        modelLabel: "Seedance 2.5",
        seconds: "4",
        costSummary: "预计费用：约 ¥14.97",
    });
    expect(spec.title).toBe("确认转 1080P 成片");
    expect(spec.okText).toBe("确认生成");
    expect(spec.cancelText).toBe("取消");
    expect(spec.content).toContain("模型：Seedance 2.5 · 分辨率：1080P · 时长：4 秒");
    expect(spec.content).toContain("预计费用：约 ¥14.97");
    expect(spec.content).toContain("仅支持输出 1080P");
});
