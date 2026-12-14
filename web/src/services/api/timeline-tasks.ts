import { isBrowserWorkspace } from "@/services/browser-workspace";
import { assertCanonicalPlan, type CanonicalPlanOptions, type CanonicalSourceMeta, type CanonicalTimelinePlan } from "@/lib/timeline/timeline-canonical-plan";
import { ApiError, getTransportFailureKind, http, type HttpRequestConfig } from "@/services/api/request";
import type { GenerationTask } from "@/services/api/task-center";
import type { TimelineProject } from "@/types/timeline";
import type { ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { listCustomTranscriptionModels } from "@/lib/timeline/transcription-model-selection";
import { BeefTVConnectionChangedError, getBeefTVConnectionEpoch } from "@/services/api/beeftv-connection";
import { useConfigStore } from "@/stores/use-config-store";

// The local backend may spend 30 seconds fetching the managed catalog before
// admitting a cloud task. Keep a response margin without retrying submissions.
const TRANSCRIPTION_ADMISSION_TIMEOUT_MS = 35_000;

function transcriptionTransportError(error: unknown, submitting: boolean): unknown {
    const kind = getTransportFailureKind(error);
    if (!kind) return error;
    const cause = error instanceof ApiError ? error.cause : error;
    const timedOut = kind === "timeout";
    return new ApiError(submitting
        ? (timedOut ? "转写提交等待超时，任务可能已创建。请先到任务中心确认状态。" : "转写提交连接中断，任务状态尚未确认。请先到任务中心查看。")
        : (timedOut ? "读取转写模型超时，请检查本机引擎与模型服务的连接后重试。" : "无法连接转写模型服务，请检查本机引擎与模型服务的连接后重试。"),
        { cause, status: error instanceof ApiError ? error.status : undefined });
}

export type TranscriptionCatalogItem = ChannelModelCatalogItem & {
    provider?: string;
};

export type TranscriptionCatalog = {
    models: TranscriptionCatalogItem[];
    localWhisperConfigured: boolean;
};

function customTranscriptionCatalogItems(): TranscriptionCatalogItem[] {
    return listCustomTranscriptionModels(useConfigStore.getState().config).map((item) => ({
        id: item.value,
        displayName: item.label,
        supportedEndpointTypes: ["audio.transcriptions"],
        provider: item.provider,
    }));
}

export async function getTranscriptionCatalog(config?: HttpRequestConfig): Promise<TranscriptionCatalog> {
    const connectionEpoch = getBeefTVConnectionEpoch();
    const customModels = customTranscriptionCatalogItems();
    try {
        const result = await http.post<{ models: ChannelModelCatalogItem[]; localWhisperConfigured?: boolean }>(
            "/beeftv/connection/models",
            { allowDisconnected: true },
            { timeout: TRANSCRIPTION_ADMISSION_TIMEOUT_MS, ...config },
        );
        if (connectionEpoch !== getBeefTVConnectionEpoch()) throw new BeefTVConnectionChangedError();
        const officialModels: TranscriptionCatalogItem[] = (result.models ?? [])
            .filter(item => item.supportedEndpointTypes?.includes("audio.transcriptions"))
            .map(item => ({ ...item, provider: "beeftv" }));
        return {
            models: [...officialModels, ...customModels],
            localWhisperConfigured: result.localWhisperConfigured === true,
        };
    } catch (error) {
        if (error instanceof BeefTVConnectionChangedError) throw error;
        throw transcriptionTransportError(error, false);
    }
}

export async function getTranscriptionModels(config?: HttpRequestConfig) {
    return (await getTranscriptionCatalog(config)).models;
}

// 时间线字幕转写任务 API。
// 创建入参与后端 TimelineTranscriptionCreateRequest 保持同名字段，结果由任务中心统一查询。

export type TimelineTranscriptionCreateRequest = {
    model?: string;
    resourceId: string;
    language?: string;
    projectId?: string;
    clientOperationId?: string;
};

export type TimelineTranscriptionResult = {
    segments: TimelineTranscriptionSegment[];
    srt?: string;
    language?: string;
};

export type TimelineTranscriptionSegment = {
    startMs: number;
    endMs: number;
    text: string;
};

export async function createTimelineTranscriptionTask(
    payload: TimelineTranscriptionCreateRequest,
    config?: HttpRequestConfig,
): Promise<GenerationTask> {
    try {
        return await http.post<GenerationTask>("/timeline/transcriptions", payload, { ...(payload.model ? { timeout: TRANSCRIPTION_ADMISSION_TIMEOUT_MS } : {}), ...config });
    } catch (error) { throw transcriptionTransportError(error, true); }
}

// 时间线成片渲染任务 API。
// timeline 直接传 TimelineProject；后端使用同名字段构建渲染输入，未知字段由后端边界忽略。
// 任务完成后由任务中心读取 ResultJSON，并按 TimelineRenderResult 解包。

export type TimelineRenderCreateRequest = {
    projectId: string;
    timeline: TimelineProject;
    options?: CanonicalPlanOptions;
    clientOperationId?: string;
};

export type TimelineRenderResult = {
    resourceId: string;
    fileName?: string;
    size?: number;
    durationMs?: number;
    subtitleSrt?: string;
};

export async function createTimelineRenderTask(
    payload: TimelineRenderCreateRequest,
    config?: HttpRequestConfig,
): Promise<GenerationTask> {
    return http.post<GenerationTask>("/timeline/renders", payload, config);
}

export type TimelineRenderPlanCompileRequest = {
    timeline: TimelineProject;
    sources?: CanonicalSourceMeta[];
    options?: CanonicalPlanOptions;
};

/** Both transports run editing.Compile. Planning never submits a render task. */
export async function compileTimelineRenderPlan(
    payload: TimelineRenderPlanCompileRequest,
    signal?: AbortSignal,
): Promise<CanonicalTimelinePlan> {
    const plan = isBrowserWorkspace()
        ? await (await import("@/lib/timeline/browser-timeline-planner")).compileBrowserTimelinePlan(payload, signal)
        : await http.post<CanonicalTimelinePlan>("/timeline/render-plan", payload, { signal });
    assertCanonicalPlan(plan);
    return plan;
}
