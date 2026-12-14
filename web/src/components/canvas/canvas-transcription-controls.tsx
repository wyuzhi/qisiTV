import { CanvasCatalogModelPicker } from "@/components/canvas/canvas-catalog-model-picker";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "antd";
import { navigateToSettings } from "@/lib/settings-navigation";
import {
    buildTranscriptionPickerOptions,
    createTranscriptionCatalogLoader,
    describeTranscriptionMode,
    type TranscriptionCatalogLoader,
    type TranscriptionModelOption,
} from "@/lib/timeline/transcription-model-selection";
import { BeefTVConnectionChangedError } from "@/services/api/beeftv-connection";
import { getTranscriptionCatalog } from "@/services/api/timeline-tasks";
import { isNoAudioStreamError } from "@/services/ensure-media-resource";
import {
    attachLocalExecutorResult,
    beginLocalExecutorSession,
    isLocalExecutorSessionStop,
    localExecutorFrozenInputKey,
    localExecutorIntentAfterError,
    localExecutorIntentAfterSubmit,
    nextLocalExecutorClientOperationId,
    runOwnedTimelineTranscription,
    type LocalExecutorIntentState,
} from "@/services/local-executor-session";
import type { SrtEntry } from "@/types/timeline";

export function CanvasTranscriptionControls({
    projectId,
    nodeId,
    resourceId,
    hasMediaSource,
    ensureResourceId,
    disabled,
    onResult,
    onRunningChange,
}: {
    projectId: string;
    nodeId: string;
    resourceId: string | null;
    hasMediaSource?: boolean;
    ensureResourceId?: (signal: AbortSignal) => Promise<string>;
    disabled: boolean;
    onResult: (entries: SrtEntry[]) => void;
    onRunningChange: (running: boolean) => void;
}) {
    const [models, setModels] = useState<TranscriptionModelOption[]>([]);
    const [model, setModel] = useState("");
    const [localWhisperConfigured, setLocalWhisperConfigured] = useState<boolean | null>(null);
    const [loading, setLoading] = useState(false);
    const [status, setStatus] = useState("");
    const [running, setRunning] = useState(false);
    const controllerRef = useRef<AbortController | null>(null);
    const intentRef = useRef<LocalExecutorIntentState | null>(null);
    const busyRef = useRef(false);
    const mountedRef = useRef(true);
    const modelRef = useRef(model);
    modelRef.current = model;
    const userSelectedRef = useRef(false);
    const projectRef = useRef(projectId);
    projectRef.current = projectId;
    const catalogLoaderRef = useRef<TranscriptionCatalogLoader | null>(null);
    if (!catalogLoaderRef.current) {
        catalogLoaderRef.current = createTranscriptionCatalogLoader({
            fetchCatalog: async (signal) => {
                const catalog = await getTranscriptionCatalog({ signal });
                return {
                    models: catalog.models.map((item) => ({ value: item.id, label: item.displayName || item.id, provider: item.provider })),
                    localWhisperConfigured: catalog.localWhisperConfigured,
                };
            },
            isMounted: () => mountedRef.current,
            isBusy: () => busyRef.current,
            getCurrentModel: () => modelRef.current,
            isUserSelected: () => userSelectedRef.current,
            onLoadingChange: setLoading,
            onClearStatusBeforeRefresh: () => setStatus(""),
            onCatalogApplied: (resolved) => {
                setModels(resolved.models);
                setLocalWhisperConfigured(resolved.localWhisperConfigured);
                setModel(resolved.model);
                if (resolved.shouldSetStatus) setStatus(resolved.status);
            },
            onError: (error, { silentOnError, shouldSetStatus }) => {
                if (error instanceof BeefTVConnectionChangedError) return;
                if (!silentOnError && shouldSetStatus) {
                    setStatus(error instanceof Error ? error.message : "读取转写模型失败");
                }
            },
        });
    }

    const refresh = useCallback((options?: { silentOnError?: boolean }) => {
        return catalogLoaderRef.current!.refresh(options);
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        void catalogLoaderRef.current!.refresh({ silentOnError: true });
        return () => {
            mountedRef.current = false;
            catalogLoaderRef.current?.dispose();
            controllerRef.current?.abort();
            onRunningChange(false);
        };
    }, [onRunningChange]);

    const handleModelChange = (nextModel: string) => {
        userSelectedRef.current = true;
        setModel(nextModel);
        setStatus("");
    };

    const hasSource = Boolean(resourceId || hasMediaSource);
    const localWhisperMissing = !model && localWhisperConfigured === false;

    const transcribe = async () => {
        if (!hasSource || localWhisperMissing || busyRef.current || catalogLoaderRef.current?.isLoading()) return;
        busyRef.current = true;
        setRunning(true);
        onRunningChange(true);
        setStatus(resourceId ? "排队中…" : "正在准备素材…");
        const controller = new AbortController();
        controllerRef.current = controller;
        const session = beginLocalExecutorSession(projectId, { controller, getLiveProjectId: () => projectRef.current });
        let intent: LocalExecutorIntentState | null = null;
        try {
            const resolvedResourceId = resourceId || (ensureResourceId ? await ensureResourceId(controller.signal) : "");
            if (!resolvedResourceId) {
                throw new Error("素材尚未保存到本地资源库，请稍后重试");
            }
            const frozenInputKey = localExecutorFrozenInputKey([projectId, nodeId, resolvedResourceId, model]);
            const clientOperationId = nextLocalExecutorClientOperationId(intentRef.current, frozenInputKey);
            intent = { clientOperationId, frozenInputKey };
            intentRef.current = intent;
            setStatus("排队中…");
            const { task, result } = await runOwnedTimelineTranscription({
                session,
                resourceId: resolvedResourceId,
                projectId,
                model: model || undefined,
                clientOperationId,
                onCreated: (task) => {
                    intentRef.current = localExecutorIntentAfterSubmit(clientOperationId, task, intent || undefined);
                },
                onTaskUpdate: (task) => {
                    if (mountedRef.current) setStatus(task.stage || "正在转写…");
                },
            });
            intentRef.current = localExecutorIntentAfterSubmit(clientOperationId, task, intent);
            await attachLocalExecutorResult(session, () => {
                const entries = result.segments.filter((segment) => segment.text.trim() && segment.endMs > segment.startMs).map((segment, index) => ({ ...segment, index: index + 1 }));
                if (!entries.length) {
                    setStatus("没有识别出可用字幕");
                    return;
                }
                onResult(entries);
                setStatus(`已识别 ${entries.length} 条字幕，可编辑后保存或导出 SRT`);
            });
        } catch (error) {
            if (intent) intentRef.current = localExecutorIntentAfterError(intentRef.current || intent, error);
            if (mountedRef.current && !isLocalExecutorSessionStop(error)) {
                setStatus(isNoAudioStreamError(error) ? "该视频不含音轨，无法识别语音字幕" : (error instanceof Error ? error.message : "转写失败"));
            }
        } finally {
            busyRef.current = false;
            if (mountedRef.current) {
                setRunning(false);
                onRunningChange(false);
            }
        }
    };

    return (
        <div className="media-editor-transcription flex flex-col gap-2" style={{ borderColor: "var(--workspace-border)" }}>
            <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-[200px] flex-1"><CanvasCatalogModelPicker label="转写模型" capability="audio" preferenceKey="transcription" value={model} onChange={handleModelChange} disabled={disabled || loading} options={buildTranscriptionPickerOptions(models, localWhisperConfigured)} /></div>
                <Button size="small" disabled={disabled} loading={loading} onClick={() => void refresh()}>
                    刷新转写模型
                </Button>
                <Button size="small" disabled={disabled || !hasSource || loading || localWhisperMissing} loading={running} onClick={() => void transcribe()}>
                    自动转写字幕
                </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--editor-muted)]">
                <span>
                    {!hasSource
                        ? "素材上传完成后即可自动转写。"
                        : describeTranscriptionMode({ model, modelsCount: models.length, localWhisperConfigured, surface: "subtitle-dialog" })}
                </span>
                {localWhisperConfigured === false && !model ? (
                    <Button size="small" type="link" className="h-auto px-0 text-xs" onClick={() => navigateToSettings({ section: "general" })}>
                        去配置本地 Whisper
                    </Button>
                ) : null}
            </div>
            {status && (
                <p role="status" className="text-xs">
                    {status}
                </p>
            )}
            {running && <p className="text-xs text-[var(--editor-muted)]">关闭窗口后，转写任务仍会继续，可在任务中心查看。</p>}
        </div>
    );
}
