import { useEffect, useMemo, useRef, useState } from "react";
import { App, Select } from "antd";
import { Copy, Film, LoaderCircle } from "lucide-react";

import { useCanvasNodeActions } from "@/components/canvas/canvas-node-action-context";
import { useCopyText } from "@/hooks/use-copy-text";
import type { CanvasTheme } from "@/lib/canvas-theme";
import {
    buildReversePromptResultTitle,
    buildReverseTargetModelOptions,
    FACT_OUTPUT_MODE_OPTIONS,
} from "@/lib/canvas/video-reverse-prompt";
import { generationErrorMessage } from "@/lib/generation-error";
import { compileMediaFacts, type FactOutputMode } from "@/services/api/operations";
import { useEffectiveConfig } from "@/stores/use-config-store";
import type { CanvasNodeData, CanvasVideoReversePromptState } from "@/types/canvas";

type CanvasReversePromptBarProps = {
    node: CanvasNodeData;
    theme: CanvasTheme;
    projectId?: string;
    readOnly?: boolean;
};

export function CanvasReversePromptBar({ node, theme, projectId, readOnly = false }: CanvasReversePromptBarProps) {
    const state = node.metadata?.videoReversePrompt;
    const config = useEffectiveConfig();
    const { updateNode, spawnReversePromptVideoNodes } = useCanvasNodeActions();
    const copyText = useCopyText();
    const { message } = App.useApp();
    const [compiling, setCompiling] = useState(false);
    const seqRef = useRef(0);
    const abortRef = useRef<AbortController | null>(null);

    useEffect(() => () => {
        abortRef.current?.abort();
    }, []);

    const targetOptions = useMemo(() => buildReverseTargetModelOptions(config), [config]);

    if (!state?.factIR) return null;

    const showTargetModel = state.outputMode === "video_prompt" || state.outputMode === "frame_and_video";
    const showToggles = state.outputMode !== "fact_json";
    const partCount = state.compiled?.partCount ?? state.compiled?.parts?.length ?? 1;
    const canSpawnVideo = !readOnly && showTargetModel && Boolean(spawnReversePromptVideoNodes);
    const sourceTitle = node.title.split(" · ")[0] || "视频";

    const recompile = async (patch: Partial<CanvasVideoReversePromptState>) => {
        if (readOnly || !updateNode) return;
        const nextState: CanvasVideoReversePromptState = { ...state, ...patch };
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const seq = ++seqRef.current;
        setCompiling(true);
        try {
            const response = await compileMediaFacts({
                canvasId: projectId,
                factIR: nextState.factIR,
                outputMode: nextState.outputMode,
                targetModel: nextState.targetModel,
                includeNegative: nextState.includeNegative,
                includeAudio: nextState.includeAudio,
                separateLocks: nextState.separateLocks,
                replacementSubject: nextState.replacementSubject,
                signal: controller.signal,
            });
            if (controller.signal.aborted || seq !== seqRef.current) return;
            const compiled = response.result;
            const nextTitle = buildReversePromptResultTitle(sourceTitle, compiled.outputMode, nextState.targetModel);
            updateNode(node.id, (current) => ({
                ...current,
                title: nextTitle,
                metadata: {
                    ...current.metadata,
                    content: compiled.text,
                    richText: undefined,
                    videoReversePrompt: {
                        ...nextState,
                        outputMode: compiled.outputMode,
                        targetFamily: compiled.targetFamily,
                        compiled,
                    },
                },
            }));
        } catch (error) {
            if (controller.signal.aborted || seq !== seqRef.current) return;
            if (error instanceof DOMException && error.name === "AbortError") return;
            message.error(`切换编译失败：${generationErrorMessage(error)}`);
        } finally {
            if (seq === seqRef.current) setCompiling(false);
        }
    };

    const toggleChip = (label: string, active: boolean, onClick: () => void) => (
        <button
            type="button"
            disabled={readOnly || compiling}
            aria-pressed={active}
            onClick={onClick}
            className="rounded-[var(--r-sm)] border px-1.5 py-0.5 text-[11px] leading-tight transition-colors disabled:opacity-50"
            style={{
                background: active ? theme.accent.primarySoft : "transparent",
                borderColor: active ? theme.accent.primary : theme.node.edge,
                color: active ? theme.accent.primary : theme.node.muted,
            }}
        >
            {label}
        </button>
    );

    return (
        <div
            data-canvas-no-zoom
            data-testid="canvas-reverse-prompt-bar"
            className="shrink-0 space-y-1.5 border-b px-3 py-2 text-xs"
            style={{ background: theme.node.panel, borderColor: theme.node.edge, color: theme.node.text }}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
        >
            <div className="flex flex-wrap items-center gap-1.5">
                <Select
                    size="small"
                    aria-label="反推输出形态"
                    disabled={readOnly}
                    popupMatchSelectWidth={false}
                    className="min-w-[104px]"
                    value={state.outputMode}
                    onChange={(value) => void recompile({ outputMode: value as FactOutputMode })}
                    options={FACT_OUTPUT_MODE_OPTIONS.map((item) => ({
                        value: item.value,
                        label: item.shortLabel,
                    }))}
                />
                {showTargetModel ? (
                    <Select
                        size="small"
                        aria-label="目标视频模型方言"
                        disabled={readOnly}
                        popupMatchSelectWidth={false}
                        className="min-w-[126px] max-w-[180px]"
                        value={state.targetModel}
                        onChange={(value) => void recompile({ targetModel: String(value) })}
                        options={targetOptions.map((item) => ({
                            value: item.value,
                            label: item.configured ? item.label : item.label.split("（")[0] || item.label,
                        }))}
                    />
                ) : null}
                <span
                    className="inline-flex items-center gap-1 rounded-[var(--r-sm)] px-1.5 py-0.5 text-[11px] font-medium tabular-nums"
                    style={{ background: theme.accent.primarySoft, color: theme.accent.primary }}
                    title="基于已缓存的 MediaFactIR 确定性编译，切换模型和形态不再重看视频、不产生费用"
                >
                    {compiling ? <LoaderCircle className="size-3 animate-spin" /> : null}
                    <span>零重看 · ¥0</span>
                </span>
                {showTargetModel && partCount > 1 ? (
                    <span
                        className="rounded-[var(--r-sm)] border px-1.5 py-0.5 text-[11px] tabular-nums"
                        style={{ borderColor: theme.node.edge, color: theme.node.muted }}
                    >
                        自动拆 {partCount} 段
                    </span>
                ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap items-center gap-1">
                    {showToggles ? (
                        <>
                            {toggleChip("负向", state.includeNegative, () => void recompile({ includeNegative: !state.includeNegative }))}
                            {toggleChip("音效", state.includeAudio, () => void recompile({ includeAudio: !state.includeAudio }))}
                            {toggleChip("角色锁", state.separateLocks, () => void recompile({ separateLocks: !state.separateLocks }))}
                        </>
                    ) : (
                        <span className="text-[11px]" style={{ color: theme.node.muted }}>
                            {(state.factIR.shots ?? []).length} 镜头 · {Math.round(state.factIR.mediaMeta.analyzedSec || state.factIR.mediaMeta.durationSec)}s 事实缓存
                        </span>
                    )}
                </div>

                <div className="flex items-center gap-1.5">
                    {canSpawnVideo ? (
                        <button
                            type="button"
                            disabled={compiling}
                            onClick={() => spawnReversePromptVideoNodes?.(node)}
                            className="inline-flex items-center gap-1 rounded-[var(--r-sm)] px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
                            style={{ background: theme.accent.primary, color: theme.accent.onPrimary }}
                        >
                            <Film className="size-3" />
                            <span>{partCount > 1 ? `生成 ${partCount} 段视频` : "发送到视频节点"}</span>
                        </button>
                    ) : null}
                    <button
                        type="button"
                        onClick={() => copyText(node.metadata?.content || "", "反推内容已复制")}
                        className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border px-2 py-0.5 text-[11px] transition-opacity hover:opacity-85"
                        style={{ borderColor: theme.node.edge, color: theme.node.text }}
                    >
                        <Copy className="size-3" />
                        <span>复制</span>
                    </button>
                </div>
            </div>
        </div>
    );
}
