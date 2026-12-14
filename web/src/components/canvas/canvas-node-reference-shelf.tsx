import { Popover, Tooltip as AntTooltip } from "antd";
import { Fragment, useState, type ComponentProps } from "react";
import { ArrowLeftRight, AtSign, FileText, ImageIcon, Link2, Music2, Pencil, SlidersHorizontal, UserRound, Video, X } from "lucide-react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { Tooltip } from "@/components/ui/base/tooltip";
import { canvasThemes } from "@/lib/canvas-theme";
import { CanvasNodeType, type CanvasNodeMetadata } from "@/types/canvas";
import { canonicalizeCanvasSlotLabel, canvasResourceDisplayName, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { imageSupportsTransparency } from "@/lib/media-transparency";
import { buildVideoFrameChangePatch, type VideoReferenceModeState } from "@/lib/canvas/video-reference-mode";
import { isProtectedResourceFileUrl } from "@/services/api/resources";

type CanvasTheme = (typeof canvasThemes)[keyof typeof canvasThemes];
type ReferenceReorderActions = Pick<ComponentProps<"button">, "draggable" | "onDragStart" | "onDragEnd" | "onKeyDown">;

export function VideoReferenceModeSwitch({
    state,
    theme,
    onChange,
    onSelectMode,
}: {
    state: VideoReferenceModeState;
    theme: CanvasTheme;
    onChange?: (patch: Partial<CanvasNodeMetadata>) => void;
    onSelectMode?: (mode: "frames" | "all") => void;
}) {
    const framesActive = state.mode === "frames";
    const allActive = state.mode === "all";
    const applyMode = (nextMode: "frames" | "all") => {
        onSelectMode?.(nextMode);
        if (!onChange) return;
        if (nextMode === "all") {
            onChange({
                videoEditOperation: "reference_to_video",
                videoStartFrameNodeId: undefined,
                videoEndFrameNodeId: undefined,
            });
            return;
        }
        onChange({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: undefined,
            videoEndFrameNodeId: undefined,
        });
    };
    const framesButton = (
        <button
            type="button"
            aria-pressed={framesActive}
            aria-disabled={!state.canSelectFrames}
            aria-label={state.endFrameSupported ? "首尾帧模式" : "首帧模式"}
            data-canvas-no-drag
            className={`inline-flex h-5 items-center rounded-[var(--r-sm)] px-2 text-[length:var(--canvas-composer-ui-fs,var(--fs-tiny))] font-medium leading-[var(--canvas-composer-ui-lh,1)] transition-colors ${state.canSelectFrames ? "cursor-pointer" : "cursor-not-allowed opacity-45"}`}
            style={{
                background: framesActive ? theme.node.panel : "transparent",
                color: framesActive ? theme.node.text : theme.node.muted,
                boxShadow: framesActive ? "0 1px 2px rgba(0, 0, 0, 0.14)" : undefined,
            }}
            onClick={(event) => {
                event.stopPropagation();
                if (!state.canSelectFrames || framesActive) return;
                applyMode("frames");
            }}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {state.endFrameSupported ? "首尾帧" : "首帧"}
        </button>
    );

    const allButton = (
        <button
            type="button"
            aria-pressed={allActive}
            aria-disabled={!state.canSelectAll}
            aria-label="全能参考模式"
            data-canvas-no-drag
            className={`inline-flex h-5 items-center rounded-[var(--r-sm)] px-2 text-[length:var(--canvas-composer-ui-fs,var(--fs-tiny))] font-medium leading-[var(--canvas-composer-ui-lh,1)] transition-colors ${state.canSelectAll ? "cursor-pointer" : "cursor-not-allowed opacity-45"}`}
            style={{
                background: allActive ? theme.node.panel : "transparent",
                color: allActive ? theme.node.text : theme.node.muted,
                boxShadow: allActive ? "0 1px 2px rgba(0, 0, 0, 0.14)" : undefined,
            }}
            onClick={(event) => {
                event.stopPropagation();
                if (!state.canSelectAll || (allActive && state.canSelectFrames)) return;
                applyMode("all");
            }}
            onPointerDown={(event) => event.stopPropagation()}
        >
            全能参考
        </button>
    );

    // 仅当模型同时支持「全能参考」时才展示顶部模式切换器；
    // 纯首帧/首尾帧模型只展示缩略图帧角标，不渲染多余切换栏。
    if (!state.canSelectAll) return null;

    return (
        <div
            role="group"
            aria-label="视频参考模式"
            data-canvas-no-drag
            data-canvas-no-zoom
            className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-[var(--r-md)] p-0.5"
            style={{ background: theme.toolbar.itemHover }}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {allButton}
            {state.framesDisabledReason ? <Tooltip title={state.framesDisabledReason}>{framesButton}</Tooltip> : framesButton}
        </div>
    );
}

export function ReferenceToolsPopover({
    canAutoMention,
    autoLinkEnabled,
    onAutoMention,
    onAutoLinkEnabledChange,
    pickConnectActive = false,
    onTogglePickConnect,
    accent,
    compact,
    label = "引用",
}: {
    canAutoMention: boolean;
    autoLinkEnabled: boolean;
    onAutoMention: () => void;
    onAutoLinkEnabledChange: (enabled: boolean) => void;
    pickConnectActive?: boolean;
    onTogglePickConnect?: () => void;
    accent: string;
    compact: boolean;
    label?: string;
}) {
    const [open, setOpen] = useState(false);
    const picker = (
        <Popover
            open={open}
            onOpenChange={setOpen}
            trigger="click"
            placement="topRight"
            rootClassName="canvas-reference-tools-popover"
            arrow={false}
            align={{ offset: [0, -8] }}
            styles={{ root: { width: "min(280px, calc(100vw - 24px))" }, container: { width: "100%" }, content: { width: "100%", padding: 10 } }}
            content={
                <div className="space-y-1.5">
                    <div>
                        <div className="text-sm font-medium leading-5">智能引用</div>
                        <div className="mt-0.5 text-xs leading-4 text-black/50 dark:text-white/50">输入素材序号或名称后按 Tab，可快速引用；按住 Option/Alt 点击节点或开启「点选连线」可快速连线并插入 @引用</div>
                    </div>
                    <div className="flex min-h-6 items-center justify-between gap-3">
                        <div className="flex items-center gap-2 text-sm"><Link2 className="size-3.5" />AutoLink</div>
                        <button
                            type="button"
                            role="switch"
                            aria-checked={autoLinkEnabled}
                            aria-label={autoLinkEnabled ? "关闭 AutoLink" : "开启 AutoLink"}
                            className="canvas-reference-autolink-switch relative inline-flex h-5 w-9 items-center rounded-full border transition-colors"
                            style={{ background: autoLinkEnabled ? `${accent}14` : "transparent", borderColor: autoLinkEnabled ? accent : "color-mix(in srgb, currentColor 22%, transparent)", color: accent }}
                            onClick={() => onAutoLinkEnabledChange(!autoLinkEnabled)}
                        >
                            <span className={`size-3.5 rounded-full shadow-sm transition-transform ${autoLinkEnabled ? "translate-x-[18px]" : "translate-x-0.5"}`} style={{ background: autoLinkEnabled ? accent : "currentColor" }} />
                        </button>
                    </div>
                    {onTogglePickConnect ? (
                        <button
                            type="button"
                            aria-pressed={pickConnectActive}
                            aria-label={pickConnectActive ? "退出点选连线引用" : "点选连线引用"}
                            className="canvas-reference-tools-pick-connect-button flex h-7 w-full items-center justify-center gap-1.5 rounded-md border px-2.5 text-sm transition-colors"
                            style={{ borderColor: accent, color: pickConnectActive ? "#fff" : accent, background: pickConnectActive ? accent : "transparent" }}
                            onClick={onTogglePickConnect}
                        >
                            <Link2 className="size-3.5" />
                            {pickConnectActive ? "正在点选连线（按 Esc 退出）" : "点选连线引用"}
                        </button>
                    ) : null}
                    <button
                        type="button"
                        className="canvas-reference-tools-mention-button flex h-7 w-full items-center justify-center gap-1.5 rounded-md border px-2.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45"
                        style={{ borderColor: accent, color: accent, background: "transparent" }}
                        disabled={!canAutoMention}
                        onClick={onAutoMention}
                    >
                        <AtSign className="size-3.5" />一键引用全文
                    </button>
                </div>
            }
        >
            <button
                type="button"
                className={`canvas-node-composer-settings-trigger canvas-node-composer-reference-tools-trigger inline-flex shrink-0 items-center gap-1 ${compact ? "is-compact" : ""}`}
                aria-label="智能引用"
                aria-expanded={open}
            >
                <SlidersHorizontal className="size-3.5" />
                {!compact ? <span>{label}</span> : null}
            </button>
        </Popover>
    );

    return (
        <AntTooltip title={open ? null : "智能引用"} trigger={["hover", "focus"]} mouseEnterDelay={0.12}>
            <span className="inline-flex shrink-0">{picker}</span>
        </AntTooltip>
    );
}

export function referenceShelfHeading(references: CanvasResourceReference[]) {
    const label = references.every((reference) => reference.kind === "image" || reference.kind === "character") ? "参考图" : "参考素材";
    return `${label} · ${references.length}`;
}

export function ConnectedReferenceShelf({
    targetNodeId,
    references,
    theme,
    onInsert,
    onRemove,
    onReorder,
    onReplaceReference,
    onReplaceReferenceFiles,
    videoModeState,
    videoAudioOnlyNodeIds,
    onVideoMetadataChange,
}: {
    targetNodeId?: string;
    references: CanvasResourceReference[];
    theme: CanvasTheme;
    onInsert: (reference: CanvasResourceReference) => void;
    onRemove?: (reference: CanvasResourceReference) => void;
    onReorder?: (orderedNodeIds: string[]) => void;
    onReplaceReference?: (oldReference: CanvasResourceReference, sourceNodeId: string) => void;
    onReplaceReferenceFiles?: (oldReference: CanvasResourceReference, files: File[]) => void;
    videoModeState?: VideoReferenceModeState;
    videoAudioOnlyNodeIds?: string[];
    onVideoMetadataChange?: (patch: Partial<CanvasNodeMetadata>) => void;
}) {
    const activeReferences = references.filter((item) => item.active && item.kind !== "skill");
    const [draggedReferenceId, setDraggedReferenceId] = useState<string | null>(null);
    const [dropTargetReferenceId, setDropTargetReferenceId] = useState<string | null>(null);
    if (!activeReferences.length) return null;

    const imageReferences = activeReferences.filter((item) => item.kind === "image");
    const audioOnlyVideoSet = new Set(videoAudioOnlyNodeIds ?? []);

    const toggleVideoAudioOnly = (nodeId: string) => {
        if (!onVideoMetadataChange) return;
        const next = new Set(audioOnlyVideoSet);
        if (next.has(nodeId)) next.delete(nodeId);
        else next.add(nodeId);
        onVideoMetadataChange({ videoAudioOnlyNodeIds: next.size ? [...next] : undefined });
    };

    const moveReference = (sourceId: string, targetId: string) => {
        if (!onReorder || sourceId === targetId) return;
        const sourceIndex = activeReferences.findIndex((reference) => reference.nodeId === sourceId);
        const targetIndex = activeReferences.findIndex((reference) => reference.nodeId === targetId);
        if (sourceIndex < 0 || targetIndex < 0) return;
        const ordered = [...activeReferences];
        const [moved] = ordered.splice(sourceIndex, 1);
        ordered.splice(targetIndex, 0, moved);
        const nextIds = ordered.map((reference) => reference.nodeId);
        onReorder(nextIds);
        if (videoModeState?.mode === "frames" && onVideoMetadataChange) {
            const nextImages = ordered.filter((item) => item.kind === "image");
            onVideoMetadataChange({
                videoEditOperation: "image_to_video",
                videoStartFrameNodeId: nextImages[0]?.nodeId,
                videoEndFrameNodeId: videoModeState.endFrameSupported && nextImages.length === 2 ? nextImages[1]?.nodeId : undefined,
            });
        }
    };

    const moveReferenceByOffset = (sourceId: string, offset: -1 | 1) => {
        const sourceIndex = activeReferences.findIndex((reference) => reference.nodeId === sourceId);
        const target = activeReferences[sourceIndex + offset];
        if (!target) return;
        moveReference(sourceId, target.nodeId);
    };

    const swapStartAndEndFrames = () => {
        if (!videoModeState || videoModeState.mode !== "frames" || imageReferences.length !== 2) return;
        const [first, second] = imageReferences;
        const nextStart = videoModeState.startFrameNodeId === first.nodeId ? second.nodeId : first.nodeId;
        const nextEnd = nextStart === first.nodeId ? second.nodeId : first.nodeId;
        if (onReorder) {
            const reordered = activeReferences.map((ref) => {
                if (ref.nodeId === first.nodeId) return second;
                if (ref.nodeId === second.nodeId) return first;
                return ref;
            });
            onReorder(reordered.map((ref) => ref.nodeId));
        }
        onVideoMetadataChange?.({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: nextStart,
            videoEndFrameNodeId: videoModeState.endFrameSupported ? nextEnd : undefined,
        });
    };

    const clearFrameRole = (slot: "start" | "end") => {
        if (!videoModeState || !onVideoMetadataChange) return;
        onVideoMetadataChange(
            buildVideoFrameChangePatch({
                slot,
                nextNodeId: undefined,
                currentStartFrameNodeId: videoModeState.startFrameNodeId,
                currentEndFrameNodeId: videoModeState.endFrameNodeId,
                canSelectAll: videoModeState.canSelectAll,
                clearMiddleFrameOnUnset: true,
            }),
        );
    };

    const handleFrameBadgeClick = (reference: CanvasResourceReference) => {
        if (!videoModeState || !onVideoMetadataChange) return;
        const isStart = videoModeState.startFrameNodeId === reference.nodeId;
        const isEnd = videoModeState.endFrameNodeId === reference.nodeId;
        if (!isStart && !isEnd) {
            const targetSlot: "start" | "end" = videoModeState.startFrameNodeId && videoModeState.endFrameSupported ? "end" : "start";
            onVideoMetadataChange(
                buildVideoFrameChangePatch({
                    slot: targetSlot,
                    nextNodeId: reference.nodeId,
                    currentStartFrameNodeId: videoModeState.startFrameNodeId,
                    currentEndFrameNodeId: videoModeState.endFrameNodeId,
                    canSelectAll: videoModeState.canSelectAll,
                }),
            );
            return;
        }
        if (imageReferences.length === 2 && videoModeState.endFrameSupported && videoModeState.startFrameNodeId && videoModeState.endFrameNodeId) {
            swapStartAndEndFrames();
            return;
        }
        // 单图或仅剩尾帧时点击尾帧切回首帧；仅单图且模型声明支持单尾帧时，点击首帧直接切换为尾帧。
        if (isEnd && !videoModeState.startFrameNodeId) {
            onVideoMetadataChange(
                buildVideoFrameChangePatch({
                    slot: "start",
                    nextNodeId: reference.nodeId,
                    currentStartFrameNodeId: videoModeState.startFrameNodeId,
                    currentEndFrameNodeId: videoModeState.endFrameNodeId,
                    canSelectAll: videoModeState.canSelectAll,
                    clearMiddleFrameOnUnset: true,
                }),
            );
            return;
        }
        if (imageReferences.length === 1 && isStart && !videoModeState.endFrameNodeId && videoModeState.lastFrameOnlySupported) {
            onVideoMetadataChange(
                buildVideoFrameChangePatch({
                    slot: "end",
                    nextNodeId: reference.nodeId,
                    currentStartFrameNodeId: videoModeState.startFrameNodeId,
                    currentEndFrameNodeId: videoModeState.endFrameNodeId,
                    canSelectAll: videoModeState.canSelectAll,
                    clearMiddleFrameOnUnset: true,
                }),
            );
        }
    };

    const renderVideoRoleAction = (reference: CanvasResourceReference) => {
        if (reference.kind === "video" && !reference.providerAsset && onVideoMetadataChange) {
            const isAudioOnly = audioOnlyVideoSet.has(reference.nodeId);
            return (
                <Tooltip
                    title={
                        isAudioOnly
                            ? "已设为仅引用声音（生成时自动提取音轨，不带入原画面与人脸）；点击恢复音画引用"
                            : "当前同时引用画面与声音；点击切换为「仅声音」，避免把原视频人脸带进新画面"
                    }
                >
                    <button
                        type="button"
                        aria-pressed={isAudioOnly}
                        data-reference-video-audio-only={isAudioOnly ? "true" : "false"}
                        className="mr-1.5 inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 self-center rounded px-1.5 text-[var(--fs-label)] font-medium leading-none transition-colors hover:opacity-85"
                        style={
                            isAudioOnly
                                ? { background: theme.node.activeStroke, color: theme.canvas.background }
                                : {
                                      background: theme.node.panel,
                                      color: theme.node.muted,
                                      boxShadow: "inset 0 0 0 1px color-mix(in srgb, currentColor 24%, transparent)",
                                  }
                        }
                        onPointerDown={(event) => event.stopPropagation()}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                            event.stopPropagation();
                            toggleVideoAudioOnly(reference.nodeId);
                        }}
                    >
                        <Music2 className="size-2.5" aria-hidden="true" />
                        <span>{isAudioOnly ? "仅声音" : "音画"}</span>
                    </button>
                </Tooltip>
            );
        }
        if (!videoModeState) return null;
        if (videoModeState.mode === "frames") {
            if (reference.kind !== "image") return null;
            const isStart = videoModeState.startFrameNodeId === reference.nodeId;
            const isEnd = videoModeState.endFrameNodeId === reference.nodeId;
            const assignAsEnd = !isStart && !isEnd && Boolean(videoModeState.startFrameNodeId) && videoModeState.endFrameSupported;
            const badgeLabel = isStart ? "首帧" : isEnd ? "尾帧" : assignAsEnd ? "设为尾帧" : "设为首帧";
            const bothAssigned = Boolean(videoModeState.startFrameNodeId && videoModeState.endFrameNodeId);
            const canToggleSingleStartToEnd = Boolean(imageReferences.length === 1 && isStart && !videoModeState.endFrameNodeId && videoModeState.lastFrameOnlySupported);
            const interactive = Boolean(
                onVideoMetadataChange
                && (
                    (!isStart && !isEnd)
                    || (imageReferences.length === 2 && videoModeState.endFrameSupported && bothAssigned)
                    || (isEnd && !videoModeState.startFrameNodeId)
                    || canToggleSingleStartToEnd
                ),
            );
            const canClearRole = Boolean(
                onVideoMetadataChange
                && (
                    (isEnd && (videoModeState.canSelectAll || Boolean(videoModeState.startFrameNodeId)))
                    || (isStart && (videoModeState.canSelectAll || Boolean(videoModeState.endFrameNodeId)))
                ),
            );
            const clearTooltip = isEnd
                ? (videoModeState.startFrameNodeId
                    ? "取消尾帧（仅保留首帧）"
                    : "取消尾帧（切换为全能参考）")
                : videoModeState.endFrameNodeId
                  ? (videoModeState.lastFrameOnlySupported ? "取消首帧（仅保留尾帧）" : "取消首帧")
                  : "取消首帧（切换为全能参考）";
            const tooltipText =
                !isStart && !isEnd
                    ? (assignAsEnd ? "点击设为尾帧" : "点击设为首帧")
                    : imageReferences.length === 2 && videoModeState.endFrameSupported && bothAssigned
                      ? `当前为${badgeLabel}（点击互换首尾帧）`
                      : isEnd && !videoModeState.startFrameNodeId
                        ? (videoModeState.lastFrameOnlySupported ? "当前为尾帧（点击切换为首帧）" : "当前为尾帧（点击恢复为首帧）")
                        : canToggleSingleStartToEnd
                          ? "当前为首帧（点击切换为尾帧）"
                          : `当前作为视频${badgeLabel}`;
            return (
                <span className="mr-1.5 inline-flex shrink-0 items-center gap-0.5 self-center">
                    <Tooltip title={tooltipText}>
                        <button
                            type="button"
                            aria-pressed={isStart || isEnd}
                            data-reference-frame-role={isStart ? "first_frame" : isEnd ? "last_frame" : "none"}
                            className={`inline-flex h-5 shrink-0 items-center self-center rounded px-1.5 text-[var(--fs-micro)] font-medium leading-none transition-colors ${interactive ? "cursor-pointer hover:opacity-85" : "cursor-default"}`}
                            style={
                                isStart
                                    ? { background: theme.node.activeStroke, color: theme.canvas.background }
                                    : isEnd
                                      ? {
                                            background: theme.toolbar.activeBg,
                                            color: theme.node.text,
                                            boxShadow: `inset 0 0 0 1px ${theme.node.activeStroke}`,
                                        }
                                      : {
                                            background: theme.node.panel,
                                            color: theme.node.muted,
                                            boxShadow: "inset 0 0 0 1px color-mix(in srgb, currentColor 24%, transparent)",
                                        }
                            }
                            onPointerDown={(event) => event.stopPropagation()}
                            onMouseDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                                event.stopPropagation();
                                if (interactive) handleFrameBadgeClick(reference);
                            }}
                        >
                            {badgeLabel}
                        </button>
                    </Tooltip>
                    {canClearRole ? (
                        <Tooltip title={clearTooltip}>
                            <button
                                type="button"
                                aria-label={isEnd ? "取消尾帧" : "取消首帧"}
                                data-reference-frame-clear={isEnd ? "last_frame" : "first_frame"}
                                data-canvas-no-drag
                                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded transition-opacity hover:opacity-85"
                                style={{ background: theme.toolbar.itemHover, color: theme.node.muted }}
                                onPointerDown={(event) => event.stopPropagation()}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    clearFrameRole(isEnd ? "end" : "start");
                                }}
                            >
                                <X className="size-2.5" aria-hidden="true" />
                            </button>
                        </Tooltip>
                    ) : null}
                </span>
            );
        }

        return null;
    };

    return (
        <>
            <div className="canvas-node-composer-references" role="group" aria-label="已连接素材">
                <div className="canvas-node-composer-references-track thin-scrollbar">
                    {activeReferences.map((reference, index) => {
                        const displayName = canvasResourceDisplayName(reference);
                        const isDropTarget = dropTargetReferenceId === reference.id;
                        const showSwapAfter =
                            videoModeState?.mode === "frames" &&
                            videoModeState.endFrameSupported &&
                            imageReferences.length === 2 &&
                            Boolean(videoModeState.startFrameNodeId && videoModeState.endFrameNodeId) &&
                            reference.nodeId === imageReferences[0]?.nodeId;
                        const reorderActions: ReferenceReorderActions | undefined = onReorder ? {
                            draggable: true,
                            onDragStart: (event) => {
                                setDraggedReferenceId(reference.nodeId);
                                event.dataTransfer.effectAllowed = "move";
                                event.dataTransfer.setData("text/plain", reference.nodeId);
                            },
                            onDragEnd: () => setDraggedReferenceId(null),
                            onKeyDown: (event) => {
                                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                                event.preventDefault();
                                event.stopPropagation();
                                moveReferenceByOffset(reference.nodeId, event.key === "ArrowLeft" ? -1 : 1);
                            },
                        } : undefined;
                        const removeButton = onRemove ? (
                            <button
                                type="button"
                                className="canvas-node-reference-remove"
                                title="移除参考并删除连接"
                                aria-label={`移除参考 ${displayName}`}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    onRemove(reference);
                                }}
                                onPointerDown={(event) => event.stopPropagation()}
                            >
                                <X className="size-3" />
                            </button>
                        ) : null;
                        return (
                            <Fragment key={reference.id}>
                                <span
                                    className="canvas-node-reference-chip"
                                    data-reference-chip="true"
                                    data-reference-id={reference.id}
                                    data-reference-node-id={reference.nodeId}
                                    data-reference-label={reference.label}
                                    data-reference-title={reference.title || reference.label}
                                    data-target-node-id={targetNodeId}
                                    data-dragging={draggedReferenceId === reference.nodeId || undefined}
                                    data-drop-target={isDropTarget ? "true" : undefined}
                                    style={{
                                        boxShadow: isDropTarget ? "0 0 0 2px #3b82f6, 0 0 16px rgba(59, 130, 246, 0.45)" : undefined,
                                    }}
                                    onDragOver={(event) => {
                                        if (draggedReferenceId) {
                                            if (!onReorder) return;
                                            event.preventDefault();
                                            event.dataTransfer.dropEffect = "move";
                                            return;
                                        }
                                        const hasImageNode = event.dataTransfer.types.includes("application/x-canvas-image-node-id");
                                        const hasFiles = event.dataTransfer.types.includes("Files");
                                        if (hasImageNode || hasFiles) {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            event.dataTransfer.dropEffect = "copy";
                                            if (dropTargetReferenceId !== reference.id) {
                                                setDropTargetReferenceId(reference.id);
                                            }
                                        }
                                    }}
                                    onDragLeave={(event) => {
                                        if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                                            if (dropTargetReferenceId === reference.id) {
                                                setDropTargetReferenceId(null);
                                            }
                                        }
                                    }}
                                    onDrop={(event) => {
                                        if (dropTargetReferenceId === reference.id) {
                                            setDropTargetReferenceId(null);
                                        }
                                        if (draggedReferenceId) {
                                            event.preventDefault();
                                            const sourceId = draggedReferenceId || event.dataTransfer.getData("text/plain");
                                            setDraggedReferenceId(null);
                                            moveReference(sourceId, reference.nodeId);
                                            return;
                                        }
                                        const sourceNodeId = event.dataTransfer.getData("application/x-canvas-image-node-id");
                                        if (sourceNodeId && sourceNodeId !== reference.nodeId && onReplaceReference) {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            onReplaceReference(reference, sourceNodeId);
                                            return;
                                        }
                                        const files = Array.from(event.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
                                        if (files.length && onReplaceReferenceFiles) {
                                            event.preventDefault();
                                            event.stopPropagation();
                                            onReplaceReferenceFiles(reference, files);
                                            return;
                                        }
                                    }}
                                >
                                    <span className="canvas-node-reference-tile">
                                        <ReferenceTileInsert
                                            reference={reference}
                                            theme={theme}
                                            order={index + 1}
                                            previewEnabled={!draggedReferenceId}
                                            reorderActions={reorderActions}
                                            onInsert={onInsert}
                                        />
                                        {removeButton}
                                    </span>
                                    {renderVideoRoleAction(reference)}
                                </span>
                                {showSwapAfter ? (
                                    <Tooltip title="互换首尾帧">
                                        <button
                                            type="button"
                                            aria-label="互换首尾帧"
                                            data-canvas-no-drag
                                            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center self-center rounded-full transition-colors hover:opacity-85"
                                            style={{
                                                background: theme.toolbar.itemHover,
                                                color: theme.node.text,
                                                boxShadow: `inset 0 0 0 1px ${theme.node.stroke}`,
                                            }}
                                            onPointerDown={(event) => event.stopPropagation()}
                                            onMouseDown={(event) => event.stopPropagation()}
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                swapStartAndEndFrames();
                                            }}
                                        >
                                            <ArrowLeftRight className="size-3" />
                                        </button>
                                    </Tooltip>
                                ) : null}
                            </Fragment>
                        );
                    })}
                </div>
            </div>
        </>
    );
}

function ReferenceTileInsert({ reference, theme, order, previewEnabled, reorderActions, onInsert }: {
    reference: CanvasResourceReference;
    theme: CanvasTheme;
    order: number;
    previewEnabled: boolean;
    reorderActions?: ReferenceReorderActions;
    onInsert: (reference: CanvasResourceReference) => void;
}) {
    const [open, setOpen] = useState(false);
    const displayName = canvasResourceDisplayName(reference);
    const slot = canonicalizeCanvasSlotLabel(reference.label);
    const number = slot?.match(/\d+$/u)?.[0] ?? order;
    const previewStorageKey = reference.kind === "video" ? reference.previewStorageKey : reference.drawingId ? undefined : reference.storageKey;
    const hasPreview = (reference.kind === "image" || reference.kind === "video" || reference.kind === "character") &&
        Boolean(reference.previewUrl || previewStorageKey);
    const insertLabel = `插入 @${displayName}${slot && slot !== displayName ? `（${slot}）` : ""}`;
    const button = (
        <button
            {...reorderActions}
            type="button"
            className="canvas-node-reference-insert"
            aria-label={insertLabel}
            aria-description={reorderActions ? "可拖动或使用左右方向键调整顺序" : undefined}
            title={hasPreview ? undefined : insertLabel}
            style={{ outlineColor: theme.node.activeStroke }}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => {
                if (!reorderActions) event.preventDefault();
                event.stopPropagation();
            }}
            onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
                onInsert(reference);
            }}
            onKeyDown={(event) => {
                if (event.key === "Escape" && open) {
                    event.stopPropagation();
                    setOpen(false);
                } else {
                    reorderActions?.onKeyDown?.(event);
                }
            }}
        >
            <ReferenceThumbnail reference={reference} />
            <span className="canvas-node-reference-order" aria-hidden
                data-reference-slot-label={displayName !== slot ? slot ?? undefined : undefined}
            >{number}</span>
        </button>
    );
    if (!hasPreview) return button;

    return (
        <Popover
            open={open && previewEnabled}
            onOpenChange={(next) => setOpen(next && previewEnabled)}
            trigger={["hover", "focus"]}
            mouseEnterDelay={0.18}
            mouseLeaveDelay={0}
            placement="top"
            arrow={false}
            destroyOnHidden
            styles={{ root: { pointerEvents: "none" }, content: { padding: 6 } }}
            content={(
                <CachedResourceImage
                    eager
                    src={reference.previewUrl}
                    storageKey={previewStorageKey}
                    previewSize={512}
                    alt={displayName}
                    className={`canvas-node-reference-hover-image ${reference.kind === "image" && (reference.transparentCapable ?? imageSupportsTransparency({ url: reference.previewUrl })) ? "media-alpha-checker" : ""}`}
                    fallback={<span className="px-2 py-1 text-xs text-foreground/65">预览暂不可用</span>}
                    loadingFallback={<span className="px-2 py-1 text-xs text-foreground/65">正在加载预览</span>}
                />
            )}
        >
            {button}
        </Popover>
    );
}

function ReferenceThumbnail({ reference }: { reference: CanvasResourceReference }) {
    const [failedUrl, setFailedUrl] = useState<string | null>(null);
    const previewUrl = reference.previewUrl && !isProtectedResourceFileUrl(reference.previewUrl) && reference.previewUrl !== failedUrl ? reference.previewUrl : "";
    const showAlphaChecker = reference.kind === "image" && (reference.transparentCapable ?? imageSupportsTransparency({ url: previewUrl }));
    if (reference.kind === "image" && previewUrl) return <img src={previewUrl} alt="" draggable={false} className={`size-full object-cover ${showAlphaChecker ? "media-alpha-checker media-alpha-checker-sm" : ""}`} onError={() => setFailedUrl(previewUrl)} />;
    if (reference.kind === "video" && previewUrl) return <img src={previewUrl} alt="" className="size-full bg-black object-cover" loading="lazy" decoding="async" onError={() => setFailedUrl(previewUrl)} />;
    if (reference.kind === "character" && previewUrl) return <img src={previewUrl} alt="" className="size-full bg-black/5 object-contain" onError={() => setFailedUrl(previewUrl)} />;

    const Icon = reference.sourceType === CanvasNodeType.Drawing ? Pencil : reference.kind === "character" ? UserRound : reference.kind === "audio" ? Music2 : reference.kind === "video" ? Video : reference.kind === "image" ? ImageIcon : FileText;
    return (
        <span className="grid size-full place-items-center bg-black/10 text-current dark:bg-white/10">
            <Icon className="size-3.5 opacity-75" />
        </span>
    );
}
