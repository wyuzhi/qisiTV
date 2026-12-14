import { App } from "antd";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { useResourceVideoPlayback } from "@/hooks/use-resource-video-playback";
import { extractOwnedResourceId } from "@/lib/canvas/canvas-resource-id";
import { buildCanvasMediaDownloadFileName, mediaFileExtension } from "@/lib/canvas/canvas-media-download";
import { buildLibTVVideoSourceUrl } from "@/lib/canvas/libtv-import";
import { canvasThemes } from "@/lib/canvas-theme";
import { formatImageRatio } from "@/lib/image-display-format";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { isProtectedResourceFileUrl } from "@/services/api/resources";
import { downloadOwnedOrBrowserMedia, isWailsNativeShell } from "@/services/desktop-media-save";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { modelDisplayName, useEffectiveConfig } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";
import { createDefaultSubtitleStyle } from "@/types/timeline";

import { CanvasSubtitleOverlay } from "../canvas-subtitle-overlay";
import { CanvasMediaInfoSidebar, formatDateTimeExact } from "./canvas-media-info-sidebar";
import { CanvasMediaViewer } from "./canvas-media-viewer";
import {
    CanvasVideoFilmstrip,
    CanvasVideoStepper,
    collectPlayableCanvasVideoNodes,
    isVideoViewerArrowShortcutIgnoredTarget,
} from "./canvas-video-filmstrip";
import { MediaExportMenu } from "./media-export-menu";

const VideoPlayer = lazy(() => import("@/components/video-player").then((module) => ({ default: module.VideoPlayer })));

type Props = {
    node: CanvasNodeData;
    videos?: CanvasNodeData[];
    onSelectNode?: (nodeId: string) => void;
    onClose: () => void;
    onOpenNodeInfo?: (nodeId: string) => void;
};

export function CanvasVideoViewer({ node, videos, onSelectNode, onClose, onOpenNodeInfo }: Props) {
    const { message } = App.useApp();
    const theme = canvasThemes[useActiveTheme()];
    const config = useEffectiveConfig();
    const [sidebarOpen, setSidebarOpen] = useState(true);
    const [metrics, setMetrics] = useState<{ nodeId: string; width: number; height: number; durationMs: number }>();
    const [currentTimeMs, setCurrentTimeMs] = useState(0);

    useEffect(() => {
        setCurrentTimeMs(0);
    }, [node.id]);

    const playableVideos = useMemo(
        () => (videos && videos.length > 0 ? collectPlayableCanvasVideoNodes(videos, node) : [node]),
        [videos, node],
    );
    const currentIndex = useMemo(
        () => playableVideos.findIndex((item) => item.id === node.id),
        [playableVideos, node.id],
    );
    const canNavigate = Boolean(onSelectNode && playableVideos.length > 1 && currentIndex >= 0);
    const canPrev = canNavigate && currentIndex > 0;
    const canNext = canNavigate && currentIndex < playableVideos.length - 1;

    const goPrev = useCallback(() => {
        if (!onSelectNode || currentIndex <= 0) return;
        const target = playableVideos[currentIndex - 1];
        if (target) onSelectNode(target.id);
    }, [currentIndex, onSelectNode, playableVideos]);

    const goNext = useCallback(() => {
        if (!onSelectNode || currentIndex < 0 || currentIndex >= playableVideos.length - 1) return;
        const target = playableVideos[currentIndex + 1];
        if (target) onSelectNode(target.id);
    }, [currentIndex, onSelectNode, playableVideos]);

    useEffect(() => {
        if (!canNavigate) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
            if (document.fullscreenElement) return;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            if (isVideoViewerArrowShortcutIgnoredTarget(event.target)) return;
            if (event.key === "ArrowLeft" && canPrev) {
                event.preventDefault();
                goPrev();
            } else if (event.key === "ArrowRight" && canNext) {
                event.preventDefault();
                goNext();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [canNavigate, canPrev, canNext, goPrev, goNext]);

    const metadata = node.metadata;
    const subtitleEntries = metadata?.subtitleEntries || [];
    const subtitleStyle = metadata?.subtitleStyle || createDefaultSubtitleStyle();
    const activeSubtitleEntry = subtitleEntries.find((entry) => currentTimeMs >= entry.startMs && currentTimeMs < entry.endMs);
    const activeSubtitleHighlight = activeSubtitleEntry
        ? (metadata?.subtitleHighlights || []).find((item) => item.entryIndex === activeSubtitleEntry.index)
        : undefined;
    const content = metadata?.content || "";
    const fallback = metadata?.importSource?.provider === "libtv" ? buildLibTVVideoSourceUrl(content) : content;
    const playback = useResourceVideoPlayback(metadata?.storageKey || "", fallback);
    const title = node.title || "视频";
    const activeMetrics = metrics?.nodeId === node.id ? metrics : undefined;
    const width = activeMetrics?.width || metadata?.naturalWidth || 0;
    const height = activeMetrics?.height || metadata?.naturalHeight || 0;
    const durationMs = activeMetrics?.durationMs || metadata?.durationMs || 0;
    const ratio = width > 0 && height > 0 ? width / height : 16 / 9;
    const resourceId = extractOwnedResourceId(metadata?.storageKey, content);
    const extension = mediaFileExtension(metadata?.mimeType, content);
    const fileSize = metadata?.bytes ? formatBytes(metadata.bytes) : "";
    const fileDetails = [fileSize, extension?.toUpperCase()].filter(Boolean).join(" · ");
    const rows = [
        { label: "模型", value: metadata?.model ? modelDisplayName(config, metadata.model) : "未记录" },
        { label: "比例", value: formatImageRatio(metadata?.size, width, height) },
        ...(metadata?.vquality ? [{ label: "分辨率", value: metadata.vquality }] : []),
        { label: "像素尺寸", value: width && height ? `${width} × ${height} px` : "未记录" },
        { label: "视频时长", value: durationMs > 0 ? formatDuration(durationMs) : "未记录" },
        ...(typeof metadata?.hasAudio === "boolean" ? [{ label: "音轨", value: metadata.hasAudio ? "有" : "无" }] : []),
        { label: "文件大小", value: fileDetails || "未记录" },
        { label: "生成时间", value: formatDateTimeExact(metadata?.taskCompletedAt || metadata?.taskCreatedAt) },
    ];

    const downloadOriginal = async () => {
        const fileName = buildCanvasMediaDownloadFileName(node);
        const browserUrl = isProtectedResourceFileUrl(fallback)
            ? ((!playback.compatible ? playback.url : "") || fallback)
            : (fallback || playback.url);
        const result = await downloadOwnedOrBrowserMedia({
            resourceId: resourceId || undefined,
            browserUrl,
            fileName,
        });
        if (result === "saved") {
            if (isWailsNativeShell()) {
                message.success("已保存视频");
                return "已保存视频";
            }
            return "已开始下载";
        }
    };

    const loading = <span role="status">正在加载视频…</span>;

    return (
        <CanvasMediaViewer
            kind="视频"
            testIdPrefix="canvas-video"
            title={title}
            theme={theme}
            titleDetails={canNavigate ? (
                <CanvasVideoStepper
                    currentIndex={currentIndex}
                    total={playableVideos.length}
                    theme={theme}
                    onPrev={goPrev}
                    onNext={goNext}
                />
            ) : undefined}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((value) => !value)}
            onClose={onClose}
            actions={<MediaExportMenu theme={theme} onDownload={downloadOriginal} />}
            sidebar={<CanvasMediaInfoSidebar
                kind="视频"
                testIdPrefix="canvas-video"
                theme={theme}
                prompt={metadata?.prompt?.trim() || ""}
                rows={rows}
                onOpenNodeInfo={onOpenNodeInfo ? () => {
                    onClose();
                    onOpenNodeInfo(node.id);
                } : undefined}
            />}
        >
            <div className={`media-viewer-video-stage-wrap${canNavigate ? " has-sibling-nav" : ""}`}>
                {canNavigate ? (
                    <button
                        type="button"
                        data-testid="canvas-video-stage-prev"
                        aria-label="上一条视频"
                        title="上一条视频 (←)"
                        disabled={!canPrev}
                        className="media-viewer-stage-nav prev"
                        style={{ borderColor: theme.toolbar.border, background: theme.node.panel, color: theme.node.text }}
                        onClick={goPrev}
                    >
                        <ChevronLeft className="size-4" />
                    </button>
                ) : null}

                <div className="media-viewer-video-stage">
                    {playback.error ? (
                        <div role="status" className="text-center">
                            <p>视频暂时无法播放</p>
                            <button type="button" className="mt-2 rounded-[var(--r-md)] border px-3 py-1" onClick={playback.retry}>重试</button>
                        </div>
                    ) : playback.url ? (
                        <Suspense fallback={loading}>
                            <div className="media-viewer-video-frame" style={{ aspectRatio: ratio, width: `min(100cqw, ${ratio * 100}cqh)` }}>
                                <VideoPlayer key={`${node.id}:${playback.url}`} src={playback.url} mimeType={playback.compatible ? "video/mp4" : metadata?.mimeType}
                                    title={title} className="absolute inset-0 size-full bg-black" hasAudio={metadata?.hasAudio} enableSpaceToggle
                                    onTimeUpdate={(seconds) => setCurrentTimeMs(Math.max(0, Math.round(seconds * 1000)))}
                                    onVideoMetadata={({ videoWidth, videoHeight, duration }) => {
                                        setMetrics({ nodeId: node.id, width: videoWidth, height: videoHeight, durationMs: Number.isFinite(duration) ? duration * 1000 : 0 });
                                    }}
                                    onError={() => { if (!playback.requestCompatible()) playback.fail(); }}
                                />
                                {activeSubtitleEntry && activeSubtitleEntry.text.trim() ? (
                                    <CanvasSubtitleOverlay text={activeSubtitleEntry.text} highlight={activeSubtitleHighlight} style={subtitleStyle} />
                                ) : null}
                            </div>
                        </Suspense>
                    ) : loading}
                </div>

                {canNavigate ? (
                    <button
                        type="button"
                        data-testid="canvas-video-stage-next"
                        aria-label="下一条视频"
                        title="下一条视频 (→)"
                        disabled={!canNext}
                        className="media-viewer-stage-nav next"
                        style={{ borderColor: theme.toolbar.border, background: theme.node.panel, color: theme.node.text }}
                        onClick={goNext}
                    >
                        <ChevronRight className="size-4" />
                    </button>
                ) : null}
            </div>

            {canNavigate && onSelectNode ? (
                <CanvasVideoFilmstrip
                    videos={playableVideos}
                    activeNodeId={node.id}
                    theme={theme}
                    onSelectNode={onSelectNode}
                />
            ) : null}
        </CanvasMediaViewer>
    );
}
