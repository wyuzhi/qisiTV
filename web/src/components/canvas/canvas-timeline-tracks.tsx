import { Button, Dropdown, type MenuProps } from "antd";
import { Tooltip } from "@/components/ui/base/tooltip";
import {
    ArrowLeftToLine,
    Captions,
    Eye,
    EyeOff,
    FolderOpen,
    Image as ImageIcon,
    Library,
    Lock,
    LockOpen,
    Magnet,
    Maximize2,
    Music2,
    Plus,
    Redo2,
    Scissors,
    Trash2,
    Undo2,
    Upload,
    Video,
    Volume2,
    VolumeX,
    ZoomIn,
    ZoomOut,
} from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";

import { CanvasTimelineRuler } from "./canvas-timeline-ruler";
import type { TimelineClipDragGuide } from "./use-timeline-clip-drag";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { formatTimelineTime, getTimelineClipTitle } from "@/lib/timeline/timeline-view";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineProject, TimelineTrack } from "@/types/timeline";

export { CanvasTimelineInspector } from "./canvas-timeline-inspector";

export const TRACK_ROW_HEIGHT = 52;
export const TIMELINE_UPLOAD_ACCEPT = ".mp4,.mov,.m4v,.mkv,.webm,.avi,.mp3,.wav,.m4a,.aac,.flac,.ogg,.opus,.png,.jpg,.jpeg,.webp";

function nodeMenuIcon(type: CanvasNodeData["type"]) {
    if (type === "video") return <Video className="size-3.5 shrink-0" />;
    if (type === "image") return <ImageIcon className="size-3.5 shrink-0" />;
    return <Music2 className="size-3.5 shrink-0" />;
}

type CanvasTimelineToolbarProps = {
    theme: CanvasTheme;
    playheadMs: number;
    onResetPlayhead?: () => void;
    canUndo: boolean;
    canRedo: boolean;
    onUndo: () => void;
    onRedo: () => void;
    snapEnabled: boolean;
    onToggleSnap: () => void;
    rippleEnabled: boolean;
    onToggleRipple: () => void;
    onCloseGaps: () => void;
    onZoomOut: () => void;
    onZoomIn: () => void;
    onFitZoom: () => void;
    addableNodes: CanvasNodeData[];
    onAddNodeToTimeline: (node: CanvasNodeData) => void;
    onOpenAssetLibrary?: () => void;
    onOpenProjectAssets?: () => void;
    onUploadFiles: (files: FileList | null) => void;
    onSplitClipAtPlayhead: () => void;
    selectedCount: number;
    onDeleteSelectedClip: () => void;
    onAddManualSubtitle?: () => void;
    autoSubtitleTrigger?: ReactNode;
    pluginToolbarActions?: ReactNode;
    shortcutsTrigger?: ReactNode;
    uploadInputRef: RefObject<HTMLInputElement | null>;
};

export function CanvasTimelineToolbar({
    theme,
    playheadMs,
    onResetPlayhead,
    canUndo,
    canRedo,
    onUndo,
    onRedo,
    snapEnabled,
    onToggleSnap,
    rippleEnabled,
    onToggleRipple,
    onCloseGaps,
    onZoomOut,
    onZoomIn,
    onFitZoom,
    addableNodes,
    onAddNodeToTimeline,
    onOpenAssetLibrary,
    onOpenProjectAssets,
    onUploadFiles,
    onSplitClipAtPlayhead,
    selectedCount,
    onDeleteSelectedClip,
    onAddManualSubtitle,
    autoSubtitleTrigger,
    pluginToolbarActions,
    shortcutsTrigger,
    uploadInputRef,
}: CanvasTimelineToolbarProps) {
    const divider = (
        <span
            aria-hidden="true"
            className="mx-0.5 h-4 w-px shrink-0"
            style={{ background: theme.toolbar.border }}
        />
    );

    const addMenuItems: NonNullable<MenuProps["items"]> = [
        ...(addableNodes.length
            ? [
                  {
                      key: "canvas-group",
                      type: "group" as const,
                      label: `画布上的素材（${addableNodes.length}）`,
                      children: addableNodes.map((item) => ({
                          key: `node-${item.id}`,
                          label: (
                              <span className="inline-flex max-w-56 items-center gap-2 truncate">
                                  {nodeMenuIcon(item.type)}
                                  {item.title || "未命名素材"}
                              </span>
                          ),
                          onClick: () => onAddNodeToTimeline(item),
                      })),
                  },
                  { type: "divider" as const, key: "canvas-divider" },
              ]
            : []),
        { key: "upload", label: "上传本地文件", icon: <Upload className="size-3.5" />, onClick: () => uploadInputRef.current?.click() },
        ...(onOpenAssetLibrary ? [{ key: "library", label: "从素材库选择", icon: <Library className="size-3.5" />, onClick: () => onOpenAssetLibrary() }] : []),
        ...(onOpenProjectAssets ? [{ key: "assets", label: "从项目资产选择", icon: <FolderOpen className="size-3.5" />, onClick: () => onOpenProjectAssets() }] : []),
    ];

    return (
        <div className="canvas-timeline-toolbar media-editor-toolbar flex shrink-0 flex-wrap items-center gap-1.5" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
            <button
                type="button"
                title="回到时间线起点"
                aria-label={`当前播放头 ${formatTimelineTime(playheadMs)}，点击回到起点`}
                onClick={onResetPlayhead}
                className="min-w-[78px] rounded-md border px-2 py-1 text-center text-xs font-medium tabular-nums transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
                style={{ borderColor: theme.toolbar.border, background: theme.node.fill, color: theme.accent.primary }}
            >
                {formatTimelineTime(playheadMs)}
            </button>
            <Tooltip title="撤销（⌘/Ctrl + Z）">
                <Button size="small" aria-label="撤销" disabled={!canUndo} icon={<Undo2 className="size-3.5" />} onClick={onUndo} />
            </Tooltip>
            <Tooltip title="重做（⇧ + ⌘/Ctrl + Z）">
                <Button size="small" aria-label="重做" disabled={!canRedo} icon={<Redo2 className="size-3.5" />} onClick={onRedo} />
            </Tooltip>
            {divider}
            <Tooltip title={snapEnabled ? "关闭边缘吸附" : "开启边缘吸附"}>
                <Button size="small" icon={<Magnet className="size-3.5" />} aria-pressed={snapEnabled} onClick={onToggleSnap}>
                    {snapEnabled ? "吸附开" : "吸附关"}
                </Button>
            </Tooltip>
            <Tooltip title={rippleEnabled ? "删除、裁剪或变速缩短片段后，后续同轨片段自动向前补齐空隙" : "已关闭自动左移，删除或裁剪片段会保留空隙"}>
                <Button
                    size="small"
                    icon={<ArrowLeftToLine className="size-3.5" />}
                    aria-pressed={rippleEnabled}
                    onClick={onToggleRipple}
                >
                    {rippleEnabled ? "自动左移开" : "自动左移关"}
                </Button>
            </Tooltip>
            <Tooltip title="将视频与音频轨片段之间的空隙一键向前贴紧">
                <Button size="small" onClick={onCloseGaps}>
                    收紧空隙
                </Button>
            </Tooltip>
            {divider}
            <Button size="small" aria-label="缩小时间线" title="缩小时间线" icon={<ZoomOut className="size-3.5" />} onClick={onZoomOut} />
            <Button size="small" aria-label="放大时间线" title="放大时间线" icon={<ZoomIn className="size-3.5" />} onClick={onZoomIn} />
            <Tooltip title="缩放时间线以完整显示全部片段">
                <Button size="small" icon={<Maximize2 className="size-3.5" />} onClick={onFitZoom}>
                    适应
                </Button>
            </Tooltip>
            {divider}
            <Dropdown trigger={["click"]} placement="bottomLeft" menu={{ items: addMenuItems }}>
                <Button size="small" icon={<Plus className="size-3.5" />}>
                    {addableNodes.length > 0 ? `添加素材 (${addableNodes.length})` : "添加素材"}
                </Button>
            </Dropdown>
            <input
                ref={uploadInputRef}
                type="file"
                accept={TIMELINE_UPLOAD_ACCEPT}
                multiple
                className="hidden"
                onChange={(event) => {
                    onUploadFiles(event.target.files);
                    event.target.value = "";
                }}
            />
            <Tooltip title="在播放头处分割片段（Ctrl / ⌘ + B）">
                <Button size="small" icon={<Scissors className="size-3.5" />} onClick={onSplitClipAtPlayhead}>
                    分割
                </Button>
            </Tooltip>
            <Tooltip title="删除当前选中片段（Delete / Backspace）">
                <Button size="small" danger icon={<Trash2 className="size-3.5" />} disabled={selectedCount === 0} onClick={onDeleteSelectedClip}>
                    {selectedCount > 1 ? `删除 (${selectedCount})` : "删除片段"}
                </Button>
            </Tooltip>
            {divider}
            {onAddManualSubtitle ? (
                <Tooltip title="在当前播放头位置手动添加一条字幕文字（也可双击字幕轨添加）">
                    <Button size="small" icon={<Captions className="size-3.5" />} onClick={onAddManualSubtitle}>
                        添加字幕
                    </Button>
                </Tooltip>
            ) : null}
            {autoSubtitleTrigger}
            {pluginToolbarActions}
            <div className="ml-auto flex items-center gap-1.5">
                {shortcutsTrigger}
            </div>
        </div>
    );
}

type CanvasTimelineTrackAreaProps = {
    draft: TimelineProject;
    nodes?: CanvasNodeData[];
    theme: CanvasTheme;
    pxPerMs: number;
    durationMs: number;
    playheadMs: number;
    playing?: boolean;
    trackWidth: number;
    selectedClipIds: ReadonlySet<string>;
    dragGuide?: TimelineClipDragGuide | null;
    trackAreaRef: RefObject<HTMLDivElement | null>;
    scrollRef: RefObject<HTMLDivElement | null>;
    onSeek: (ms: number) => void;
    onSelectClips: (clipIds: string[], primaryId: string | null) => void;
    onClipPointerDown: (event: ReactPointerEvent<HTMLDivElement>, clipId: string, mode: "move" | "trim-start" | "trim-end") => void;
    onClipPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onClipPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onToggleTrackMute: (trackId: string) => void;
    onToggleTrackVisibility: (trackId: string) => void;
    onAddManualSubtitle?: (atMs?: number) => void;
    onUploadFiles: (files: FileList | null) => void;
    onTriggerUpload: () => void;
};

export function CanvasTimelineTrackArea({
    draft,
    nodes = [],
    theme,
    pxPerMs,
    durationMs,
    playheadMs,
    playing = false,
    trackWidth,
    selectedClipIds,
    dragGuide = null,
    trackAreaRef,
    scrollRef,
    onSeek,
    onSelectClips,
    onClipPointerDown,
    onClipPointerMove,
    onClipPointerUp,
    onToggleTrackMute,
    onToggleTrackVisibility,
    onAddManualSubtitle,
    onUploadFiles,
    onTriggerUpload,
}: CanvasTimelineTrackAreaProps) {
    const [dragOver, setDragOver] = useState(false);
    const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
    const marqueeStartRef = useRef<{ pointerId: number; clientX: number; clientY: number; contentX: number; contentY: number; active: boolean } | null>(null);
    const isEmpty = draft.clips.length === 0;

    // 播放中当播放头接近或超出当前水平视口边界时自动跟随滚动，避免用户看不到移动中的光标线。
    useEffect(() => {
        if (!playing) return;
        const container = trackAreaRef.current;
        if (!container || container.clientWidth <= 0) return;
        const x = Math.round(playheadMs * pxPerMs);
        const viewLeft = container.scrollLeft;
        const viewRight = viewLeft + container.clientWidth;
        const margin = Math.min(80, Math.round(container.clientWidth * 0.15));
        if (x > viewRight - margin || x < viewLeft) {
            container.scrollLeft = Math.max(0, x - Math.round(container.clientWidth * 0.25));
        }
    }, [playing, playheadMs, pxPerMs, trackAreaRef]);

    const handleBackgroundPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("[data-timeline-clip-id], [data-timeline-ruler], button")) return;
        const container = scrollRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        marqueeStartRef.current = {
            pointerId: event.pointerId,
            clientX: event.clientX,
            clientY: event.clientY,
            contentX: event.clientX - rect.left,
            contentY: event.clientY - rect.top,
            active: false,
        };
        try {
            event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
            // 合成指针环境不支持捕获时忽略
        }
    };

    const handleBackgroundPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        const start = marqueeStartRef.current;
        const container = scrollRef.current;
        if (!start || start.pointerId !== event.pointerId || !container) return;
        const dx = event.clientX - start.clientX;
        const dy = event.clientY - start.clientY;
        if (!start.active && Math.hypot(dx, dy) < 5) return;
        start.active = true;
        const rect = container.getBoundingClientRect();
        const currentX = event.clientX - rect.left;
        const currentY = event.clientY - rect.top;
        setMarqueeRect({
            left: Math.min(start.contentX, currentX),
            top: Math.min(start.contentY, currentY),
            width: Math.abs(currentX - start.contentX),
            height: Math.abs(currentY - start.contentY),
        });
        const selLeft = Math.min(start.clientX, event.clientX);
        const selRight = Math.max(start.clientX, event.clientX);
        const selTop = Math.min(start.clientY, event.clientY);
        const selBottom = Math.max(start.clientY, event.clientY);
        const hitIds: string[] = [];
        container.querySelectorAll<HTMLElement>("[data-timeline-clip-id]").forEach((el) => {
            const box = el.getBoundingClientRect();
            if (box.right >= selLeft && box.left <= selRight && box.bottom >= selTop && box.top <= selBottom) {
                const id = el.dataset.timelineClipId;
                if (id) hitIds.push(id);
            }
        });
        onSelectClips(hitIds, hitIds[hitIds.length - 1] ?? null);
    };

    const handleBackgroundPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
        const start = marqueeStartRef.current;
        if (!start || start.pointerId !== event.pointerId) return;
        marqueeStartRef.current = null;
        if (!start.active) {
            if (selectedClipIds.size > 0) {
                onSelectClips([], null);
            }
            const clickedMs = Math.min(Math.max(0, durationMs), Math.max(0, Math.round(start.contentX / Math.max(pxPerMs, 1e-6))));
            onSeek(clickedMs);
        }
        setMarqueeRect(null);
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            try {
                event.currentTarget.releasePointerCapture(event.pointerId);
            } catch {
                // 指针已释放时忽略
            }
        }
    };

    const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        if (!dragOver) setDragOver(true);
    };

    const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragOver(false);
    };

    const handleDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragOver(false);
        if (event.dataTransfer.files?.length) {
            onUploadFiles(event.dataTransfer.files);
        }
    };

    const renderTrackRow = (track: TimelineTrack) => {
        const clips = draft.clips.filter((clip) => clip.trackId === track.id).sort((a, b) => a.startMs - b.startMs);
        const hidden = track.visible === false;
        const isSubtitleTrack = track.kind === "subtitle";
        const isDragTrack = dragGuide?.trackId === track.id;
        const insertLineX = isDragTrack && dragGuide.insertLineMs !== null
            ? Math.round(dragGuide.insertLineMs * pxPerMs)
            : null;
        return (
            <div
                key={track.id}
                data-timeline-track-row={track.id}
                data-track-hidden={hidden ? "true" : "false"}
                data-track-muted={track.muted ? "true" : "false"}
                className={`relative border-b transition-opacity ${hidden ? "opacity-40" : ""}`}
                style={{ height: TRACK_ROW_HEIGHT, borderColor: theme.timeline.trackBorder, background: theme.timeline.trackFill }}
                onDoubleClick={isSubtitleTrack && onAddManualSubtitle ? (event) => {
                    const target = event.target as HTMLElement | null;
                    if (target?.closest("[data-timeline-clip-id]")) return;
                    const rect = event.currentTarget.getBoundingClientRect();
                    const clickedMs = Math.max(0, Math.round((event.clientX - rect.left) / Math.max(pxPerMs, 1e-6)));
                    onAddManualSubtitle(clickedMs);
                } : undefined}
            >
                {isSubtitleTrack && clips.length === 0 && onAddManualSubtitle ? (
                    <div className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[11px] opacity-45" style={{ color: theme.node.muted }}>
                        双击此处或点击「添加字幕」插入文字
                    </div>
                ) : null}
                {clips.map((clip) => {
                    const isSelected = selectedClipIds.has(clip.id);
                    const isDraggedClip = dragGuide?.clipId === clip.id;
                    const left = Math.round(clip.startMs * pxPerMs);
                    const width = Math.max(8, Math.round(clip.durationMs * pxPerMs));
                    const isCompactClip = width < 130;
                    const isSubtitle = clip.kind === "subtitle";
                    const clipFill = isSubtitle ? theme.timeline.clipSubtitle : clip.kind === "audio" ? theme.timeline.clipAudio : theme.timeline.clipVideo;
                    const hasSpeed = Boolean(clip.speed && Math.abs(clip.speed - 1) > 1e-6);
                    const clipTitle = getTimelineClipTitle(clip, nodes);
                    const badgeDetails = [
                        clip.transitionIn ? (clip.transitionIn.type === "crossfade" ? "叠化" : "黑场") : "",
                        hasSpeed ? `${Number((clip.speed ?? 1).toFixed(2))}x` : "",
                    ].filter(Boolean).join(" · ");
                    return (
                        <div
                            key={clip.id}
                            data-timeline-clip-id={clip.id}
                            data-timeline-clip-kind={clip.kind}
                            data-selected={isSelected}
                            data-dragging={isDraggedClip ? "true" : undefined}
                            data-timeline-clip-node-id={clip.nodeId}
                            className={`absolute top-1 flex h-[calc(100%-8px)] cursor-grab touch-none select-none items-center overflow-hidden rounded-md border text-xs leading-none active:cursor-grabbing ${isDraggedClip ? "z-20 shadow-lg" : isDragTrack ? "transition-[left] duration-100 ease-out" : ""}`}
                            style={{
                                left,
                                width,
                                background: isSelected ? theme.accent.primary : clipFill,
                                borderColor: isSelected ? theme.timeline.clipSelectedBorder : theme.timeline.trackBorder,
                                color: isSelected ? theme.accent.onPrimary : theme.node.text,
                                opacity: isDraggedClip ? 0.92 : 1,
                            }}
                            onPointerDown={(event) => onClipPointerDown(event, clip.id, "move")}
                            onPointerMove={onClipPointerMove}
                            onPointerUp={onClipPointerUp}
                            onPointerCancel={onClipPointerUp}
                            onClick={(event) => event.stopPropagation()}
                            title={`${clipTitle}${badgeDetails ? `（${badgeDetails}）` : ""} · ${formatTimelineTime(clip.startMs)}~${formatTimelineTime(clip.startMs + clip.durationMs)}`}
                        >
                            {!isSubtitle ? (
                                <div
                                    className={`absolute bottom-0 left-0 top-0 flex w-2 cursor-ew-resize touch-none items-center justify-center transition-opacity ${isSelected ? "opacity-65 hover:opacity-100" : "opacity-0 hover:opacity-100"}`}
                                    style={{ background: theme.timeline.handle }}
                                    onPointerDown={(event) => onClipPointerDown(event, clip.id, "trim-start")}
                                >
                                    <span className="h-3.5 w-0.5 rounded-full bg-current opacity-60" />
                                </div>
                            ) : null}
                            <span className={`pointer-events-none flex min-w-0 flex-1 items-center gap-1 overflow-hidden ${isCompactClip ? "px-2" : "px-2.5"}`}>
                                {clip.transitionIn ? (
                                    <span
                                        data-timeline-clip-transition={clip.transitionIn.type}
                                        className="shrink-0 rounded px-1 py-0.5 text-[11px] font-medium leading-none"
                                        style={{
                                            background: "color-mix(in srgb, currentColor 14%, transparent)",
                                            border: "1px solid color-mix(in srgb, currentColor 24%, transparent)",
                                            color: "inherit",
                                        }}
                                    >
                                        {isCompactClip ? (clip.transitionIn.type === "crossfade" ? "叠" : "黑") : (clip.transitionIn.type === "crossfade" ? "叠化" : "黑场")}
                                    </span>
                                ) : null}
                                {clip.kind === "image" ? <ImageIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" /> : null}
                                <span className="min-w-0 flex-1 truncate">{clipTitle}</span>
                                {hasSpeed ? (
                                    <span
                                        data-timeline-clip-speed
                                        className="shrink-0 rounded px-1 py-0.5 text-[11px] font-medium tabular-nums leading-none"
                                        style={{
                                            background: "color-mix(in srgb, currentColor 14%, transparent)",
                                            border: "1px solid color-mix(in srgb, currentColor 24%, transparent)",
                                            color: "inherit",
                                        }}
                                    >
                                        {Number((clip.speed ?? 1).toFixed(2))}x
                                    </span>
                                ) : null}
                            </span>
                            {!isSubtitle ? (
                                <div
                                    className={`absolute bottom-0 right-0 top-0 flex w-2 cursor-ew-resize touch-none items-center justify-center transition-opacity ${isSelected ? "opacity-65 hover:opacity-100" : "opacity-0 hover:opacity-100"}`}
                                    style={{ background: theme.timeline.handle }}
                                    onPointerDown={(event) => onClipPointerDown(event, clip.id, "trim-end")}
                                >
                                    <span className="h-3.5 w-0.5 rounded-full bg-current opacity-60" />
                                </div>
                            ) : null}
                        </div>
                    );
                })}
                {insertLineX !== null ? (
                    <div
                        data-timeline-insert-indicator
                        className="pointer-events-none absolute inset-y-0 z-30"
                        style={{ left: Math.max(0, insertLineX - 1), width: 2, background: theme.accent.primary }}
                    >
                        <span
                            className="absolute -left-[4px] top-0 size-2.5 rotate-45 rounded-[2px]"
                            style={{ background: theme.accent.primary }}
                        />
                        <span
                            className="absolute -left-[4px] bottom-0 size-2.5 rotate-45 rounded-[2px]"
                            style={{ background: theme.accent.primary }}
                        />
                    </div>
                ) : null}
                <div data-timeline-playhead className="pointer-events-none absolute inset-y-0 z-10" style={{ left: Math.round(playheadMs * pxPerMs), width: 2, background: theme.timeline.playhead }} />
            </div>
        );
    };

    const sortedTracks = draft.tracks.slice().sort((a, b) => a.order - b.order);
    return (
        <div
            className="timeline-editor-tracks relative flex min-h-44 flex-1"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <div className="flex w-28 shrink-0 flex-col overflow-hidden border-r sm:w-48" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
                <div className="shrink-0 border-b" style={{ height: 38, borderColor: theme.toolbar.border }} />
                {sortedTracks.map((track) => {
                    const hidden = track.visible === false;
                    const muted = Boolean(track.muted);
                    const canMute = track.kind === "video" || track.kind === "audio";
                    const isSubTrack = track.kind === "subtitle";
                    return (
                        <div key={track.id} className="flex items-center gap-1 border-b px-1.5 sm:gap-1.5 sm:px-2.5" style={{ height: TRACK_ROW_HEIGHT, borderColor: theme.toolbar.border }}>
                            <span className="grid size-6 shrink-0 place-items-center rounded-md text-xs font-medium" style={{ background: theme.accent.primarySoft, color: theme.accent.primary }}>
                                {track.kind === "video" ? "V" : track.kind === "audio" ? "A" : track.kind === "image" ? "I" : "S"}
                            </span>
                            <span className={`min-w-0 flex-1 truncate text-xs leading-[18px] ${hidden ? "opacity-45" : ""}`}>{track.label}</span>
                            {isSubTrack && onAddManualSubtitle ? (
                                <button
                                    type="button"
                                    data-track-add-subtitle={track.id}
                                    aria-label="在当前播放头添加字幕"
                                    title="在当前播放头添加字幕"
                                    onClick={() => onAddManualSubtitle()}
                                    className="grid size-6 shrink-0 place-items-center rounded transition hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
                                    style={{ color: theme.accent.primary, background: theme.accent.primarySoft }}
                                >
                                    <Plus className="size-3.5" />
                                </button>
                            ) : null}
                            {canMute ? (
                                <button
                                    type="button"
                                    data-track-mute-toggle={track.id}
                                    aria-label={muted ? `取消静音 ${track.label}` : `静音轨道 ${track.label}`}
                                    aria-pressed={muted}
                                    title={muted ? "取消静音" : "静音轨道"}
                                    onClick={() => onToggleTrackMute(track.id)}
                                    className="grid size-6 shrink-0 place-items-center rounded transition hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
                                    style={{
                                        color: muted ? theme.accent.primary : theme.node.muted,
                                        background: muted ? theme.accent.primarySoft : "transparent",
                                    }}
                                >
                                    {muted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                                </button>
                            ) : null}
                            <button
                                type="button"
                                data-track-visibility-toggle={track.id}
                                aria-label={hidden ? `显示轨道 ${track.label}` : `隐藏轨道 ${track.label}`}
                                aria-pressed={hidden}
                                title={hidden ? "显示轨道" : "隐藏轨道"}
                                onClick={() => onToggleTrackVisibility(track.id)}
                                className="grid size-6 shrink-0 place-items-center rounded transition hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
                                style={{
                                    color: hidden ? theme.accent.primary : theme.node.muted,
                                    background: hidden ? theme.accent.primarySoft : "transparent",
                                }}
                            >
                                {hidden ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                            </button>
                            {track.locked ? <Lock className="hidden size-3 shrink-0 opacity-45 sm:block" aria-hidden="true" /> : <LockOpen className="hidden size-3 shrink-0 opacity-30 sm:block" aria-hidden="true" />}
                        </div>
                    );
                })}
            </div>

            <div ref={trackAreaRef} className="thin-scrollbar relative min-w-0 flex-1 overflow-auto" data-canvas-no-zoom>
                <div
                    ref={scrollRef}
                    style={{ width: trackWidth }}
                    className="relative min-h-full select-none"
                    onPointerDown={handleBackgroundPointerDown}
                    onPointerMove={handleBackgroundPointerMove}
                    onPointerUp={handleBackgroundPointerUp}
                    onPointerCancel={handleBackgroundPointerUp}
                >
                    <CanvasTimelineRuler pxPerMs={pxPerMs} durationMs={durationMs} playheadMs={playheadMs} width={trackWidth} theme={theme} scrollContainerRef={trackAreaRef} onSeek={onSeek} />
                    {sortedTracks.map((track) => renderTrackRow(track))}
                    {marqueeRect ? (
                        <div
                            data-timeline-marquee
                            className="pointer-events-none absolute z-20 rounded-sm border"
                            style={{
                                left: marqueeRect.left,
                                top: marqueeRect.top,
                                width: marqueeRect.width,
                                height: marqueeRect.height,
                                borderColor: theme.accent.primary,
                                background: theme.accent.primarySoft,
                            }}
                        />
                    ) : null}
                </div>
                {isEmpty ? (
                    <div
                        data-timeline-empty-state
                        className="pointer-events-none absolute inset-x-0 bottom-0 top-[38px] flex items-center justify-center px-4"
                    >
                        <div
                            className="pointer-events-auto flex flex-col items-center gap-2 rounded-xl border border-dashed px-5 py-4 text-center"
                            style={{
                                borderColor: dragOver ? theme.accent.primary : theme.toolbar.border,
                                background: theme.toolbar.panel,
                                color: theme.node.text,
                            }}
                        >
                            <div className="text-[13px] font-medium leading-5">拖入或上传本地视频、音频、图片开始剪辑</div>
                            <div className="text-xs leading-[18px]" style={{ color: theme.node.muted }}>
                                支持 MP4 / MOV / MKV / WebM、MP3 / WAV / M4A / FLAC 与 PNG / JPG / WebP
                            </div>
                            <div className="text-xs leading-[18px]" style={{ color: theme.node.muted }}>
                                将多段视频按顺序排在同一轨道上，点击「导出成片」即可合成为一条完整视频
                            </div>
                            <Button size="small" type="primary" icon={<Upload className="size-3.5" />} onClick={onTriggerUpload}>
                                上传本地素材
                            </Button>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
}
