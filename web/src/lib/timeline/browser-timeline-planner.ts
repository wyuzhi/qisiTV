import { publicAssetUrl } from "@/lib/public-asset";
import type { TimelineRenderPlanCompileRequest } from "@/services/api/timeline-tasks";
import type { CanonicalTimelinePlan } from "./timeline-canonical-plan";

/** The worker runs the same editing.Compile used by the Go engine. */
export async function compileBrowserTimelinePlan(payload: TimelineRenderPlanCompileRequest, signal?: AbortSignal): Promise<CanonicalTimelinePlan> {
    signal?.throwIfAborted();
    const worker = new Worker(publicAssetUrl("timeline-planner/worker.js"));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
        return await new Promise<CanonicalTimelinePlan>((resolve, reject) => {
            abort = () => reject(new DOMException("导出已取消", "AbortError"));
            signal?.addEventListener("abort", abort, { once: true });
            timeout = setTimeout(() => reject(new Error("加载时间线规划器超时，请检查网络后重试")), 120_000);
            worker.onerror = () => reject(new Error("无法运行网页时间线规划器，请刷新后重试"));
            worker.onmessageerror = () => reject(new Error("无法读取时间线规划结果"));
            worker.onmessage = ({ data }) => data?.plan ? resolve(data.plan) : reject(new Error(data?.error || "未生成时间线计划"));
            worker.postMessage(payload);
        });
    } finally {
        worker.terminate();
        clearTimeout(timeout);
        if (abort) signal?.removeEventListener("abort", abort);
    }
}
