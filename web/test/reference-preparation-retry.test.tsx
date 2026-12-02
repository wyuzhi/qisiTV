import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { GenerationFailureNotice } from "../src/components/generation/generation-failure-notice";
import { explainGenerationError, shouldBlockAutomaticRetry } from "../src/lib/generation-error";
import { isNodeRegenerateBlocked, isTaskRegenerateBlocked } from "../src/lib/task-outcome";
import { selectRetryableImageBatchChildren } from "../src/pages/canvas/canvas-generation-orchestration";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import type { GenerationTask } from "../src/services/api/task-center";

const preparationMessages = [
    ["image_reference_upload_failed", "参考图片上传失败，本次尚未开始生成。请稍后重试。"],
    ["reference_media_upload_failed", "参考素材上传失败，本次尚未开始生成。请检查对象存储配置和公开读取权限后重试。"],
] as const;

function task(error: string, stage = "准备参考素材"): GenerationTask {
    return { id: "task-reference", type: "canvas_image", status: "failed", errorCode: "reference_upload_failed", error, stage, attempts: 1, createdAt: "2026-10-17T10:00:00Z", updatedAt: "2026-10-17T10:00:01Z" };
}

test("local runtime preserves confirmed preparation copy and offers only manual retry", () => {
    for (const [code, message] of preparationMessages) {
        const structured = { code: "reference_upload_failed", message };
        const explanation = explainGenerationError(structured);
        expect(explanation.category).toBe("reference_upload_failed");
        expect(explanation.message).toBe(message);
        expect(explanation.retryable).toBe(false);
        expect(explanation.uncertain).toBe(false);
        expect(shouldBlockAutomaticRetry(structured)).toBe(true);
        expect(explanation.blockManualRetry).toBe(false);
        expect(isTaskRegenerateBlocked(task(message))).toBe(false);
        const notice = renderToStaticMarkup(<GenerationFailureNotice explanation={explanation} onRetry={() => {}} />);
        expect(notice).toContain("重新生成");
        expect(notice).toContain("本次尚未开始生成");
        expect(notice).not.toContain("本地资源目录");
        if (code === "image_reference_upload_failed") expect(notice).not.toContain("检查对象存储");
    }
});

test("unknown stage overrides later preparation text in task center", () => {
    for (const [, message] of preparationMessages) {
        const explanation = explainGenerationError({ code: "reference_upload_failed", message }, { stage: "submission_unknown" });
        expect(explanation.blockManualRetry).toBe(true);
        expect(isTaskRegenerateBlocked(task(message, "submission_unknown"))).toBe(true);
        const notice = renderToStaticMarkup(<GenerationFailureNotice explanation={explanation} onRetry={() => {}} />);
        expect(notice).toContain("提交结果尚未确认");
        expect(notice).not.toContain("本次尚未开始生成");
        expect(notice).not.toContain("重新生成");
    }
});

test("untrusted HTTP echoes and upload short messages do not grant manual retry", () => {
    for (const [code, message] of preparationMessages) {
        for (const status of [400, 403, 503]) {
            for (const data of [message, { error: { code, message } }]) {
                const error = { status, data };
                expect(explainGenerationError(error).uncertain).toBe(true);
                expect(explainGenerationError(error).blockManualRetry).toBe(true);
            }
        }
        expect(explainGenerationError({ code, message: "参考图片上传失败" }).blockManualRetry).toBe(true);
    }
    const shortNotice = renderToStaticMarkup(<GenerationFailureNotice explanation={explainGenerationError("参考图片上传失败")} onRetry={() => {}} />);
    expect(explainGenerationError("参考图片上传失败").blockManualRetry).toBe(true);
    expect(shortNotice).not.toContain("重新生成");
});

test("manual canvas and batch retry keep preparation distinct from unknown submission", () => {
    for (const [, message] of preparationMessages) {
        const node: CanvasNodeData = { id: "prepared", type: CanvasNodeType.Image, title: "镜头", width: 320, height: 180, position: { x: 0, y: 0 }, metadata: { status: "error", generationErrorCode: "reference_upload_failed", errorDetails: message } };
        const unknown = { ...node, id: "unknown", metadata: { ...node.metadata, taskStage: "submission_unknown" } };
        expect(isNodeRegenerateBlocked(node.metadata)).toBe(false);
        expect(isNodeRegenerateBlocked(unknown.metadata)).toBe(true);
        expect(selectRetryableImageBatchChildren([node, unknown])).toEqual({ retryable: [node], blocked: true });
    }
});
