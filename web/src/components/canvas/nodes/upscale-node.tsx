import { useContext, useId, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Select } from "antd";
import { ArrowUp, LoaderCircle, WandSparkles } from "lucide-react";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { createDefaultUpscaleSettings, deriveUpscaleBatchState, isUpscaleChannel, type CanvasUpscaleSettings, upscaleParamsForNode, upscaleSourceKey } from "@/lib/canvas/canvas-upscale";
import { canRecoverUpscaleNode } from "@/lib/canvas/canvas-ai-upscale-task";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { EngineFeatureNotice } from "@/components/workspace/engine-feature-notice";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { ApiError, getTransportFailureKind } from "@/services/api/request";
import {
    estimateUpscale,
    getUpscaleCapabilities,
    listUpscaleModelChoices,
    resolveUpscaleModelChoice,
    supportsVideoUpscaleTargetShortEdge,
    type UpscaleModelChoice,
} from "@/services/api/media-upscale";
import { useCanvasNodeActions } from "../canvas-node-action-context";
import { CanvasNodeGraphContext, useUpstreamNodes } from "../canvas-node-graph-context";

const resolutions = [
    { label: "720P", value: 720 },
    { label: "1080P", value: 1080 },
    { label: "2K", value: 1440 },
    { label: "4K", value: 2160 },
];
const mayRetry = (failures: number, error: Error) =>
    failures < 1 && error instanceof ApiError && (error.retryable || Boolean(getTransportFailureKind(error)));

function toModelSelectOptions(choices: UpscaleModelChoice[]) {
    return choices.map(choice => ({
        value: choice.id,
        label: choice.label,
        title: choice.billingSummary ? `${choice.label} · ${choice.billingSummary}` : choice.label,
        billingSummary: choice.billingSummary,
    }));
}

export function UpscaleNodePanel({ node, theme, readOnly = false }: { node: CanvasNodeData; theme: CanvasTheme; readOnly?: boolean }) {
    const actions = useCanvasNodeActions();
    const { getNode } = useContext(CanvasNodeGraphContext);
    const imageModelId = useId();
    const videoModelId = useId();
    const videoResolutionId = useId();
    const videoScaleId = useId();
    const imageSizeId = useId();
    const upstream = useUpstreamNodes(node.id);
    const inputs = [...new Map(upstream.filter(item =>
        (item.type === CanvasNodeType.Image || item.type === CanvasNodeType.Video) &&
        item.metadata?.status !== "loading" && Boolean(item.metadata?.storageKey || item.metadata?.content),
    ).map(item => [item.id, item])).values()];
    const images = inputs.filter(item => item.type === CanvasNodeType.Image);
    const videos = inputs.filter(item => item.type === CanvasNodeType.Video);
    const config = useEffectiveConfig();
    const channels = config.channels.filter(isUpscaleChannel);
    const stored = node.metadata?.upscale || createDefaultUpscaleSettings();
    const channel = channels.find(item => item.id === stored.channelId) || channels[0];
    const likeai = channel?.apiFormat === "likeai";
    const channelId = channel?.id || "";
    const connected = Boolean(channel) && !isBrowserWorkspace();
    const saved: CanvasUpscaleSettings = likeai ? {
        ...stored,
        channelId, scale: 1,
        image: { mode: "likeai", model: stored.image.mode === "likeai" ? stored.image.model : "huoshan_image_super_resolution", modelQuality: stored.image.modelQuality || "MQ", outputFormat: "" },
        video: { mode: "likeai", model: stored.video.mode === "likeai" ? stored.video.model : "tengxun_video_super_resolution", resolution: stored.video.resolution || "1080p" },
    } : stored.image.mode === "likeai" ? createDefaultUpscaleSettings(channelId) : stored;
    const capabilities = useQuery({
        queryKey: ["media-upscale", "capabilities"],
        queryFn: ({ signal }) => getUpscaleCapabilities(signal),
        enabled: connected && !readOnly,
        retry: mayRetry,
    });
    const catalog = capabilities.data && {
        ...capabilities.data,
        modes: capabilities.data.modes.filter(mode => (mode.provider === "likeai" || mode.mode === "likeai") === likeai),
    };
    const imageChoices = listUpscaleModelChoices(catalog, "image");
    const videoChoices = listUpscaleModelChoices(catalog, "video");
    const resolvedImageChoice = resolveUpscaleModelChoice(catalog, "image", saved.image);
    const resolvedVideoChoice = resolveUpscaleModelChoice(catalog, "video", saved.video);
    const videoSupportsTargetShortEdge = supportsVideoUpscaleTargetShortEdge(resolvedVideoChoice?.billingMode);
    const availableVideoResolutions = resolvedVideoChoice?.billingMode === "selfhosted_fixed_cny"
        ? resolutions.filter(item => item.value >= 1080)
        : resolutions;
    const videoResolutionOptions = availableVideoResolutions.map(resolution => {
        const fullIndex = resolutions.findIndex(item => item.value === resolution.value);
        const prevThreshold = resolutions[fullIndex - 1]?.value ?? 0;
        return {
            ...resolution,
            disabled: videos.some(video => {
                const short = Math.min(video.metadata?.naturalWidth || 0, video.metadata?.naturalHeight || 0);
                return short > 0 && (short > resolution.value || short * 4 <= prevThreshold);
            }),
        };
    });
    const defaultTarget = videos.length ? (() => {
        const minTarget = availableVideoResolutions[0]?.value ?? 720;
        const desired = Math.max(minTarget, ...videos.map(video => {
            const width = video.metadata?.naturalWidth || 0;
            const height = video.metadata?.naturalHeight || 0;
            if (!width || !height) return 1080;
            return Math.round(Math.min(width, height) * saved.scale);
        }));
        const enabled = videoResolutionOptions.filter(item => !item.disabled);
        return enabled.find(item => item.value >= desired)?.value
            ?? enabled.at(-1)?.value
            ?? availableVideoResolutions.find(item => item.value >= desired)?.value
            ?? 2160;
    })() : undefined;
    const savedTargetValid = saved.videoTargetShortEdge !== undefined
        && videoResolutionOptions.some(item => item.value === saved.videoTargetShortEdge && !item.disabled);
    const effectiveVideoTarget = videoSupportsTargetShortEdge
        ? (savedTargetValid ? saved.videoTargetShortEdge : defaultTarget)
        : undefined;
    const imageExplicitPreserved = Boolean(
        saved.image.explicit && resolvedImageChoice && (resolvedImageChoice.id === saved.image.model || resolvedImageChoice.label === saved.image.model),
    );
    const videoExplicitPreserved = Boolean(
        saved.video.explicit && resolvedVideoChoice && (resolvedVideoChoice.id === saved.video.model || resolvedVideoChoice.label === saved.video.model),
    );
    const settings: CanvasUpscaleSettings = {
        ...saved,
        channelId,
        videoTargetShortEdge: effectiveVideoTarget,
        video: {
            ...(likeai ? { resolution: saved.video.resolution } : {}),
            mode: resolvedVideoChoice?.mode ?? saved.video.mode,
            model: resolvedVideoChoice?.id ?? saved.video.model,
            ...(videoExplicitPreserved ? { explicit: true } : {}),
        },
        image: {
            ...(likeai ? { modelQuality: saved.image.modelQuality } : {}),
            mode: resolvedImageChoice?.mode ?? saved.image.mode,
            model: resolvedImageChoice?.id ?? saved.image.model,
            outputFormat: likeai ? "" : resolvedImageChoice?.outputFormats.includes("png") ? "png" : (resolvedImageChoice?.outputFormats[0] || saved.image.outputFormat || "png"),
            ...(imageExplicitPreserved ? { explicit: true } : {}),
        },
    };
    const patch = (change: Partial<typeof settings>) => actions.updateMetadata?.(node.id, { upscale: { ...settings, ...change } });
    const handleSelectImageModel = (modelId: string) => {
        const choice = imageChoices.find(item => item.id === modelId);
        if (!choice) return;
        const nextScale = choice.scales.includes(settings.scale) ? settings.scale : (choice.scales[0] ?? 2);
        patch({
            scale: nextScale,
            image: {
                ...settings.image,
                mode: choice.mode,
                model: choice.id,
                outputFormat: choice.outputFormats.includes("png") ? "png" : (choice.outputFormats[0] || "png"),
                explicit: true,
            },
        });
    };
    const handleSelectVideoModel = (modelId: string) => {
        const choice = videoChoices.find(item => item.id === modelId);
        if (!choice) return;
        const nextSupportsTarget = supportsVideoUpscaleTargetShortEdge(choice.billingMode);
        const nextScale = choice.scales.includes(settings.scale) ? settings.scale : (choice.scales[0] ?? 2);
        const nextMin = choice.billingMode === "selfhosted_fixed_cny" ? 1080 : 720;
        const nextTarget = nextSupportsTarget
            ? (settings.videoTargetShortEdge && settings.videoTargetShortEdge >= nextMin ? settings.videoTargetShortEdge : Math.max(nextMin, defaultTarget ?? nextMin))
            : undefined;
        patch({
            scale: nextScale,
            videoTargetShortEdge: nextTarget,
            video: { ...settings.video, mode: choice.mode, model: choice.id, explicit: true },
        });
    };
    const modelAvailable = (!videos.length || Boolean(resolvedVideoChoice)) && (!images.length || Boolean(resolvedImageChoice));
    const batch = node.metadata?.upscaleBatch;
    const outputs = (batch?.items || []).flatMap(item => {
        const output = getNode?.(item.outputNodeId);
        return output ? [output] : [];
    });
    const batchState = deriveUpscaleBatchState(batch, outputs);
    const resuming = !batchState.canStartNewBatch;
    const rejected = batch?.items.filter(item => item.status === "rejected" && !item.taskId && !item.detachedResult) ?? [];
    const canRetryBatch = !batchState.running && rejected.length > 0;
    const quoteInputs = canRetryBatch
        ? rejected.map(item => ({ source: getNode?.(item.sourceNodeId), savedParams: item.params }))
        : inputs.map(source => ({ source, savedParams: undefined }));
    const prepareResource = actions.prepareUpscaleResource;
    const quote = useQuery({
        queryKey: ["media-upscale", "quote", settings, quoteInputs.map(({ source, savedParams }) => [source && upscaleSourceKey(source), savedParams])],
        queryFn: async ({ signal }) => Promise.all(quoteInputs.map(async ({ source, savedParams }) => {
            if (!source) throw new Error("找不到原素材，无法估价");
            if (!prepareResource) throw new Error("暂时无法准备超分素材");
            const params = savedParams ?? upscaleParamsForNode(settings, source, await prepareResource(source));
            signal.throwIfAborted();
            const estimate = await estimateUpscale(params, signal);
            return { sourceId: source.id, sourceKey: upscaleSourceKey(source), params, reservation: estimate.reservation, priceKnown: estimate.priceKnown };
        })),
        enabled: !readOnly && connected && Boolean(prepareResource) && quoteInputs.length > 0
            && (canRetryBatch || (!resuming && Boolean(modelAvailable))),
        retry: false,
        staleTime: 30_000,
    });
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const recoverable = outputs.filter(canRecoverUpscaleNode);
    const run = async (recover = false) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        setNotice("");
        try {
            if (recover) {
                for (const output of recoverable) await actions.recoverUpscaleResult?.(output);
            } else {
                if (!resuming) patch({});
                await actions.startUpscaleBatch?.({ ...node, metadata: { ...node.metadata, upscale: settings } }, quote.data);
            }
        } catch (cause) {
            setNotice(cause instanceof Error ? cause.message : "处理失败，请查看原任务状态");
            if (!resuming || canRetryBatch) void quote.refetch();
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    };
    const imageSize = images.length === 1 ? images[0].metadata : undefined;
    const imageScales = (resolvedImageChoice?.scales || [1, 2, 3, 4]).map(value => {
        if (!imageSize?.naturalWidth || !imageSize.naturalHeight) {
            return { value, label: ["原始尺寸", "高清", "超清", "最大尺寸"][value - 1] };
        }
        const width = imageSize.naturalWidth * value;
        const height = imageSize.naturalHeight * value;
        const longEdge = Math.max(width, height);
        return {
            value,
            label: longEdge < 1024 ? `${longEdge} px` : `${Number((longEdge / 1024).toFixed(2))}K`,
            title: `${width} × ${height}`,
        };
    });
    const videoScales = (resolvedVideoChoice?.scales || [1, 2, 3, 4]).map(value => ({ value, label: `${value}x` }));
    const actionLabel = !resuming ? (batchState.total ? "开始新批次" : "开始批量超分")
        : batchState.running ? "继续 / 查询批次" : canRetryBatch ? "重试未提交项" : "查询原批次";
    const reservation = quote.data?.reduce((sum, item) => sum + item.reservation, 0);
    const modelError = capabilities.isError || Boolean(capabilities.data && !modelAvailable);
    const status = (!connected && !readOnly ? "请先配置支持超分的模型服务" : "")
        || (!inputs.length ? "从左侧连接图片或视频" : "")
        || (resuming && !canRetryBatch ? `已完成 ${batchState.succeeded}/${batchState.total}${batchState.failed ? ` · ${batchState.failed} 项失败` : ""}` : "")
        || (modelError ? "暂时无法加载超分模型" : "")
        || (capabilities.isFetching ? "正在加载超分模型…" : "")
        || (quote.isFetching ? "正在估价…" : "")
        || (quote.error?.message ?? "")
        || (quote.data?.some(item => item.priceKnown === false) ? "由 LikeAI 按实际用量结算，提交前请确认费用" : "")
        || (reservation !== undefined ? `预计先扣 ¥${reservation.toFixed(2)}` : "提交前获取费用");
    const submitDisabled = busy || !actions.startUpscaleBatch
        || ((!resuming || canRetryBatch) && (!connected || !quote.data?.length || quote.isFetching || quote.isError))
        || (!resuming && (!inputs.length || !modelAvailable));
    const showImage = images.length > 0;
    const showVideo = videos.length > 0;
    const mixedMedia = showImage && showVideo;
    const statusIsError = notice || quote.isError || modelError;
    const renderModelOption = (option: { label?: unknown; data?: { billingSummary?: string } }) => (
        <div className="flex flex-col py-0.5 leading-tight">
            <span className="truncate font-medium">{String(option.label ?? "")}</span>
            {option.data?.billingSummary ? (
                <span className="truncate text-xs opacity-65">{option.data.billingSummary}</span>
            ) : null}
        </div>
    );
    if (isBrowserWorkspace()) return <EngineFeatureNotice feature="图片和视频超分" />;
    return (
        <section aria-label="画质提升参数"
            className="canvas-node-composer canvas-node-composer--libtv canvas-node-composer-type flex flex-col gap-2.5"
            style={{ background: theme.node.panel, color: theme.node.text, boxShadow: theme.node.shadow,
                "--canvas-composer-surface": theme.node.panel, "--canvas-composer-control-surface": theme.toolbar.itemHover } as CSSProperties}>
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
                {channels.length > 1 ? <>
                    <span style={{ color: theme.node.muted }}>服务</span>
                    <Select aria-label="超分渠道" size="small" value={channelId} disabled={readOnly || busy || resuming}
                        options={channels.map(item => ({ value: item.id, label: item.name }))}
                        onChange={channelId => patch({ channelId })} />
                </> : null}
                {!showImage && !showVideo ? <>
                    <span style={{ color: theme.node.muted }}>模型</span>
                    <div className="flex min-w-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium" style={{ background: theme.toolbar.itemHover }}>
                        <WandSparkles aria-hidden className="size-3.5 shrink-0" />
                        <span className="truncate">{channel?.name || "画质提升"}</span>
                    </div>
                </> : null}
                {showImage ? <>
                    <label htmlFor={imageModelId} style={{ color: theme.node.muted }}>{mixedMedia ? "图片模型" : "模型"}</label>
                    <Select
                        id={imageModelId}
                        aria-label="图片超分模型"
                        size="small"
                        popupMatchSelectWidth={false}
                        disabled={readOnly || busy || resuming || !imageChoices.length}
                        placeholder="正在加载模型…"
                        options={toModelSelectOptions(imageChoices)}
                        optionRender={renderModelOption}
                        value={resolvedImageChoice?.id}
                        onChange={handleSelectImageModel}
                    />
                </> : null}
                {showVideo ? <>
                    <label htmlFor={videoModelId} style={{ color: theme.node.muted }}>{mixedMedia ? "视频模型" : "模型"}</label>
                    <Select
                        id={videoModelId}
                        aria-label="视频超分模型"
                        size="small"
                        popupMatchSelectWidth={false}
                        disabled={readOnly || busy || resuming || !videoChoices.length}
                        placeholder="正在加载模型…"
                        options={toModelSelectOptions(videoChoices)}
                        optionRender={renderModelOption}
                        value={resolvedVideoChoice?.id}
                        onChange={handleSelectVideoModel}
                    />
                </> : null}
                {showVideo && videoSupportsTargetShortEdge ? <>
                    <label htmlFor={videoResolutionId} style={{ color: theme.node.muted }}>分辨率</label>
                    <Select
                        id={videoResolutionId}
                        aria-label="输出清晰度"
                        size="small"
                        disabled={readOnly || busy || resuming}
                        options={videoResolutionOptions}
                        value={settings.videoTargetShortEdge}
                        onChange={videoTargetShortEdge => patch({ videoTargetShortEdge })}
                    />
                </> : null}
                {showVideo && !likeai && !videoSupportsTargetShortEdge && !showImage ? <>
                    <label htmlFor={videoScaleId} style={{ color: theme.node.muted }}>视频倍率</label>
                    <Select
                        id={videoScaleId}
                        aria-label="视频放大倍率"
                        size="small"
                        disabled={readOnly || busy || resuming}
                        options={videoScales}
                        value={settings.scale}
                        onChange={scale => patch({ scale })}
                    />
                </> : null}
                {likeai && showImage ? <>
                    <label htmlFor={imageSizeId} style={{ color: theme.node.muted }}>图片质量</label>
                    <Select id={imageSizeId} aria-label="超清质量" size="small" value={settings.image.modelQuality}
                        disabled={readOnly || busy || resuming} options={[{value: "LQ", label: "低 LQ"}, {value: "MQ", label: "标准 MQ"}, {value: "HQ", label: "高 HQ"}]}
                        onChange={modelQuality => patch({ image: { ...settings.image, modelQuality } })} />
                </> : null}
                {likeai && showVideo ? <>
                    <label htmlFor={videoResolutionId} style={{ color: theme.node.muted }}>视频清晰度</label>
                    <Select id={videoResolutionId} aria-label="输出清晰度" size="small" value={settings.video.resolution}
                        disabled={readOnly || busy || resuming} options={["1080p", "1440p", "2160p"].map(value => ({ value, label: value }))}
                        onChange={resolution => patch({ video: { ...settings.video, resolution } })} />
                </> : null}
                {showImage && !likeai ? <>
                    <label htmlFor={imageSizeId} style={{ color: theme.node.muted }}>{showVideo && !videoSupportsTargetShortEdge ? "输出尺寸/倍率" : "图片尺寸"}</label>
                    <Select id={imageSizeId} aria-label="图片输出尺寸" size="small" value={settings.scale}
                        options={imageScales} disabled={readOnly || busy || resuming} onChange={scale => patch({ scale })} />
                </> : null}
            </div>
            <footer className="flex min-w-0 items-center justify-end gap-2">
                <span role={statusIsError ? "alert" : "status"} className="min-w-0 flex-1 break-words tabular-nums" style={{ color: theme.node.muted }}>{notice ? `${notice} · ${status}` : status}</span>
                {!readOnly && modelError && connected ? <Button size="small" onClick={() => void capabilities.refetch()}>重试加载模型</Button> : null}
                {!readOnly && quote.isError ? <Button size="small" onClick={() => void quote.refetch()}>重新估价</Button> : null}
                {!readOnly && recoverable.length ? <Button size="small" disabled={busy} onClick={() => void run(true)}>取回结果</Button> : null}
                {!readOnly ? <Button type="text" className="canvas-node-composer-submit canvas-node-composer-submit-canvas"
                    aria-label={actionLabel} title={actionLabel} disabled={submitDisabled} aria-busy={busy || undefined}
                    style={{ "--canvas-composer-submit-action": submitDisabled ? theme.toolbar.itemHover : theme.node.activeStroke,
                        "--canvas-composer-submit-action-fg": submitDisabled ? theme.node.faint : theme.canvas.background } as CSSProperties}
                    onClick={() => void run()}>
                    <span className="canvas-node-composer-submit-action" aria-hidden>
                        {busy ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" /> : <ArrowUp className="size-3.5" strokeWidth={2.4} />}
                    </span>
                </Button> : null}
            </footer>
        </section>
    );
}
