import { memo, useCallback, useLayoutEffect, useMemo, type RefObject } from "react";

import { modelDisplayName, type AiConfig } from "@/stores/use-config-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import {
    resolveAgentSpotlightRenderState,
    type AgentStageSpotlight,
} from "./canvas-agent-choreography";
import { applyAgentSpotlightDimming } from "./canvas-assistant-highlight";
import "./canvas-agent-stage-overlay.css";

type CanvasAgentStageOverlayProps = {
    containerRef: RefObject<HTMLDivElement | null>;
    spotlight: AgentStageSpotlight | null;
    nodeById: Map<string, CanvasNodeData>;
    visibleNodes: CanvasNodeData[];
    connections: CanvasConnection[];
    viewportScale: number;
    lodActive?: boolean;
    effectiveConfig?: AiConfig;
    suppressedPromptNodeId?: string | null;
};

export const CanvasAgentStageOverlay = memo(function CanvasAgentStageOverlay({
    containerRef,
    spotlight,
    nodeById,
    visibleNodes,
    connections,
    viewportScale,
    lodActive = false,
    effectiveConfig,
    suppressedPromptNodeId,
}: CanvasAgentStageOverlayProps) {
    const resolveModelLabel = useCallback(
        (rawModel: string) => (effectiveConfig ? modelDisplayName(effectiveConfig, rawModel) : rawModel),
        [effectiveConfig],
    );

    const renderState = useMemo(
        () =>
            resolveAgentSpotlightRenderState(spotlight, nodeById, connections, {
                suppressedPromptNodeId,
                resolveModelLabel: effectiveConfig ? resolveModelLabel : undefined,
            }),
        [connections, effectiveConfig, nodeById, resolveModelLabel, spotlight, suppressedPromptNodeId],
    );

    // 跟随可视节点刷新同步压暗状态（单一所有权）：虚拟化卡片挂上 DOM 的同一帧即刻点亮；LOD 全景下不压暗。
    const visibleNodeKey = useMemo(
        () => visibleNodes.map((n) => n.id).join(","),
        [visibleNodes],
    );

    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        applyAgentSpotlightDimming(
            container,
            spotlight?.focusNodeIds ?? [],
            Boolean(spotlight?.spotlightActive && !lodActive),
            renderState.parentFrameIds,
        );
    }, [containerRef, lodActive, renderState.parentFrameIds, spotlight, visibleNodeKey]);

    useLayoutEffect(() => {
        const container = containerRef.current;
        return () => {
            applyAgentSpotlightDimming(containerRef.current ?? container, [], false);
        };
    }, [containerRef]);

    if (!spotlight) return null;

    const { promptNode, promptPreview, cursorTarget: cursor } = renderState;
    const fallbackInvScale = 1 / Math.max(viewportScale, 0.05);

    // 空草稿卡片内部预览与媒体下方玻璃条均以世界坐标等宽排布，在特写缩放（0.85–0.98）下清晰且飞行零跳变。
    const inlineInset = Math.min(18, Math.max(10, Math.round(promptNode ? promptNode.width * 0.04 : 14)));
    const ribbonWidth = promptNode ? Math.min(460, Math.max(320, Math.round(promptNode.width))) : 400;

    return (
        <>
            {promptPreview && promptNode && !lodActive ? (
                promptPreview.placement === "inline-draft" ? (
                    <div
                        key={`inline:${spotlight.beatKey}:${promptNode.id}`}
                        data-agent-prompt-preview="inline-draft"
                        aria-hidden="true"
                        className="canvas-agent-prompt-inline"
                        style={{
                            left: promptNode.position.x + inlineInset,
                            top: promptNode.position.y + inlineInset,
                            width: Math.max(120, promptNode.width - inlineInset * 2),
                            height: Math.max(96, promptNode.height - inlineInset * 2),
                        }}
                    >
                        <div className="canvas-agent-prompt-inline-card">
                            <div className="canvas-agent-prompt-head">
                                <span className="canvas-agent-prompt-eyebrow">
                                    <span className="canvas-agent-cursor-dot" />
                                    {promptPreview.eyebrow}
                                </span>
                                {promptPreview.chips.length > 0 ? (
                                    <div className="canvas-agent-prompt-chips">
                                        {promptPreview.chips.map((chip, idx) => (
                                            <span key={`${idx}-${chip}`} className="canvas-agent-prompt-chip">
                                                {chip}
                                            </span>
                                        ))}
                                    </div>
                                ) : null}
                            </div>
                            {promptPreview.promptText ? (
                                <p className="canvas-agent-prompt-body" data-lines="5">
                                    {promptPreview.promptText}
                                </p>
                            ) : null}
                        </div>
                    </div>
                ) : (
                    <div
                        key={`ribbon:${spotlight.beatKey}:${promptNode.id}`}
                        data-agent-prompt-preview="below-media"
                        aria-hidden="true"
                        className="canvas-agent-prompt-ribbon-anchor"
                        style={{
                            left: promptNode.position.x + promptNode.width / 2,
                            top: promptNode.position.y + promptNode.height + 12,
                            transform: "translateX(-50%)",
                        }}
                    >
                        <div className="canvas-agent-prompt-ribbon" style={{ width: ribbonWidth }}>
                            <div className="canvas-agent-prompt-head">
                                <span className="canvas-agent-prompt-eyebrow">
                                    <span className="canvas-agent-cursor-dot" />
                                    {promptPreview.eyebrow}
                                </span>
                                {promptPreview.chips.length > 0 ? (
                                    <div className="canvas-agent-prompt-chips">
                                        {promptPreview.chips.map((chip, idx) => (
                                            <span key={`${idx}-${chip}`} className="canvas-agent-prompt-chip">
                                                {chip}
                                            </span>
                                        ))}
                                    </div>
                                ) : null}
                            </div>
                            {promptPreview.promptText ? (
                                <p className="canvas-agent-prompt-body" data-lines="3">
                                    {promptPreview.promptText}
                                </p>
                            ) : null}
                        </div>
                    </div>
                )
            ) : null}

            {cursor ? (
                <div
                    data-agent-virtual-cursor="true"
                    aria-hidden="true"
                    className="canvas-agent-cursor"
                    style={{
                        transform: `translate3d(${cursor.x}px, ${cursor.y}px, 0)`,
                    }}
                >
                    <div
                        data-canvas-live-scale=""
                        data-node-lod-pinned="true"
                        className="canvas-agent-cursor-scale"
                        style={{
                            transform: `scale(var(--canvas-live-inverse-scale, ${fallbackInvScale}))`,
                        }}
                    >
                        <span
                            key={spotlight.beatKey}
                            className="canvas-agent-cursor-ripple"
                        />
                        <svg
                            className="canvas-agent-cursor-pointer"
                            viewBox="0 0 20 22"
                            fill="none"
                            xmlns="http://www.w3.org/2000/svg"
                        >
                            <path
                                d="M2.2 1.8L17.4 11.4L10.3 12.9L7.2 19.6L2.2 1.8Z"
                                fill="var(--cn-active-stroke, var(--ring))"
                                stroke="var(--background)"
                                strokeWidth="1.6"
                                strokeLinejoin="round"
                            />
                        </svg>
                        <span className="canvas-agent-cursor-pill">
                            <span className="canvas-agent-cursor-dot" />
                            <span>{spotlight.actorLabel}</span>
                        </span>
                    </div>
                </div>
            ) : null}
        </>
    );
});
