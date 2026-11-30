import { expect, test } from "bun:test";
import { generationTaskShowsProgress, generationTaskStageLabel, generationTaskStatusLabel } from "@/lib/generation-task-display";
import type { GenerationTask } from "@/services/api/task-center";

test("cancelled image with unconfirmed result does not claim recovery is running", () => {
    const task = {
        id: "cancelled-1",
        type: "canvas_image",
        status: "cancelled" as const,
        stage: "任务已取消",
        createdAt: "2026-11-20T00:00:00Z",
        updatedAt: "2026-11-20T00:00:00Z",
        attempts: 1,
        outcome: { phase: "failed" as const, regenerate: "confirm" as const, reason: "cancelled_result_unconfirmed" },
    } as GenerationTask;
    expect(generationTaskStatusLabel(task)).toBe("结果待确认");
    expect(generationTaskStageLabel(task)).toBe("任务已取消，无法确认上游是否已生成或扣费");
    expect(generationTaskShowsProgress(task)).toBe(false);

    const confirmedTask = { ...task, providerCancelStatus: "confirmed" as const };
    expect(generationTaskStatusLabel(confirmedTask)).toBe("已取消");
    expect(generationTaskStageLabel(confirmedTask)).toBe("上游已确认取消，请核对渠道后台确认是否已扣费");

    // requested/uncertain providerCancelStatus must not be shadowed when outcome=cancelled_result_unconfirmed is present.
    const requestedTask = { ...task, providerCancelStatus: "requested" as const };
    expect(generationTaskStatusLabel(requestedTask)).toBe("取消待确认");
    expect(generationTaskStageLabel(requestedTask)).toBe("已请求上游取消，正在等待确认");
    const uncertainTask = { ...task, providerCancelStatus: "uncertain" as const, providerCancelError: "上游超时未返回取消结果" };
    expect(generationTaskStatusLabel(uncertainTask)).toBe("取消待确认");

    // Allowed outcome with requested/uncertain providerCancelStatus surfaces consistent stage copy (even when error/stage exist).
    const allowedRequestedCancel = {
        ...task,
        error: "任务已取消",
        providerCancelStatus: "requested" as const,
        outcome: { phase: "failed" as const, regenerate: "allowed" as const, reason: "task_failed" },
    };
    expect(generationTaskStatusLabel(allowedRequestedCancel)).toBe("取消待确认");
    expect(generationTaskStageLabel(allowedRequestedCancel)).toBe("已请求上游取消，正在等待确认");
    const allowedUncertainCancel = { ...allowedRequestedCancel, providerCancelStatus: "uncertain" as const };
    expect(generationTaskStatusLabel(allowedUncertainCancel)).toBe("取消待确认");
    expect(generationTaskStageLabel(allowedUncertainCancel)).toBe("上游无法确认取消，状态待确认");
});

for (const [stage, label] of [["delivery_paused", "已暂停取回结果"], ["delivery_timed_out", "下载超时，可继续取回原结果"]]) {
    test(`${stage} keeps generation success separate from result delivery`, () => {
        const task = { status: "succeeded" as const, stage };
        expect(generationTaskStatusLabel(task)).toBe("待取回结果");
        expect(generationTaskStageLabel(task)).toBe(label);
        expect(generationTaskShowsProgress(task)).toBe(false);
    });
}
