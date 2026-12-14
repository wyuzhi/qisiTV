import { Button } from "antd";
import { Check, Film, Image as ImageIcon, LocateFixed, Play, Sparkles, X } from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { AssetMediaPreview } from "@/components/asset-media-preview";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { useResourceVideoPlayback } from "@/hooks/use-resource-video-playback";
import type { Asset } from "@/stores/use-asset-store";
import type { AssistantCompareCandidate, AssistantTurnComparisonGroup } from "./canvas-assistant-version-compare";
import "./canvas-assistant-version-compare.css";

const Player = lazy(() => import("@/components/video-player").then((module) => ({ default: module.VideoPlayer })));

function videoPreviewAssetForCandidate(candidate: AssistantCompareCandidate): Extract<Asset, { kind: "video" }> | null {
    if (candidate.kind !== "video" || (!candidate.videoStorageKey && !candidate.videoUrl)) return null;
    return {
        id: candidate.node.id,
        kind: "video",
        title: candidate.title,
        coverUrl: candidate.previewUrl || "",
        category: "material",
        tags: [],
        status: "confirmed",
        source: "canvas",
        createdAt: "",
        updatedAt: "",
        data: {
            url: candidate.videoUrl || "",
            storageKey: candidate.videoStorageKey || "",
            width: 0,
            height: 0,
            bytes: 0,
            mimeType: candidate.node.metadata?.mimeType || "video/mp4",
        },
    };
}

function CandidateInlineVideoPlayer({ candidate, onClose }: { candidate: AssistantCompareCandidate; onClose: () => void }) {
    const playback = useResourceVideoPlayback(candidate.videoStorageKey || "", candidate.videoUrl || "", true);
    return (
        <div className="canvas-assistant-compare-player" data-testid="assistant-compare-inline-player">
            {playback.error ? (
                <div className="canvas-assistant-compare-player-status" role="status">
                    <span>暂时无法播放试样，请点击定位在画布查看。</span>
                    <Button size="small" type="text" icon={<X size={13} />} onClick={onClose}>收起</Button>
                </div>
            ) : playback.url ? (
                <Suspense fallback={<div className="canvas-assistant-compare-player-status">正在读取播放器…</div>}>
                    <Player
                        key={playback.url}
                        src={playback.url}
                        title={candidate.title}
                        mimeType={playback.compatible ? "video/mp4" : candidate.node.metadata?.mimeType || "video/mp4"}
                        autoPlay
                        compactControls
                        className="w-full"
                        onError={() => { if (!playback.requestCompatible()) playback.fail(); }}
                    />
                </Suspense>
            ) : (
                <div className="canvas-assistant-compare-player-status">正在读取试样视频…</div>
            )}
        </div>
    );
}

type Props = {
    group: AssistantTurnComparisonGroup;
    readOnly?: boolean;
    disabled?: boolean;
    selectedCandidateId?: string | null;
    onLocate: (nodeIds: string[]) => void;
    onPickCandidate?: (candidate: AssistantCompareCandidate, action: "upscale" | "proceed") => void;
};

export function CanvasAssistantVersionCompareCard({
    group,
    readOnly = false,
    disabled = false,
    selectedCandidateId = null,
    onLocate,
    onPickCandidate,
}: Props) {
    const [playingNodeId, setPlayingNodeId] = useState<string | null>(null);
    const isSample = group.mode === "sample";
    const single = group.candidates.length === 1;
    const title = isSample
        ? single ? "试样结果已就绪" : "试样与多版本对比"
        : `对比并选择定稿（${group.candidates.length} 版）`;
    const hasVideoCandidate = group.candidates.some((candidate) => candidate.kind === "video");
    const hint = isSample
        ? "悬停预览或点击播放验收画面与声音，满意后可直接升清精出"
        : hasVideoCandidate
            ? "悬停预览或点击播放视频，图片可点击定位到画布节点，选中一版继续推进"
            : "点击画面可定位到画布节点，选中一版继续推进";

    return (
        <section className="canvas-assistant-compare-card" aria-label={title} data-testid="assistant-version-compare-card">
            <div className="canvas-assistant-compare-head">
                <div className="min-w-0">
                    <div className="canvas-assistant-compare-title">{title}</div>
                    <div className="canvas-assistant-compare-hint">{hint}</div>
                </div>
            </div>

            <div className="canvas-assistant-compare-grid" data-single={single ? "true" : undefined}>
                {group.candidates.map((candidate) => {
                    const picked = selectedCandidateId ? selectedCandidateId === candidate.node.id : candidate.isPrimary;
                    const primaryAction: "upscale" | "proceed" = candidate.isLowResSample ? "upscale" : "proceed";
                    const primaryLabel = candidate.isLowResSample ? "选中此版精出高清" : "选中此版继续";
                    const subParts = [candidate.qualityLabel, candidate.durationLabel, candidate.modelLabel].filter(Boolean);
                    const videoPreviewAsset = videoPreviewAssetForCandidate(candidate);
                    const isPlaying = playingNodeId === candidate.node.id && Boolean(videoPreviewAsset);
                    const fallback = (
                        <span className="canvas-assistant-compare-thumb-fallback" aria-hidden="true">
                            {candidate.kind === "video" ? <Film size={20} /> : <ImageIcon size={20} />}
                        </span>
                    );
                    return (
                        <article
                            key={candidate.node.id}
                            className="canvas-assistant-compare-item"
                            data-selected={picked ? "true" : undefined}
                            data-playing={isPlaying ? "true" : undefined}
                            data-candidate-node-id={candidate.node.id}
                        >
                            {isPlaying ? (
                                <CandidateInlineVideoPlayer candidate={candidate} onClose={() => setPlayingNodeId(null)} />
                            ) : (
                                <button
                                    type="button"
                                    className="canvas-assistant-compare-thumb-btn"
                                    aria-label={videoPreviewAsset ? `播放预览 ${candidate.title}` : `定位查看 ${candidate.title}`}
                                    onClick={() => {
                                        if (videoPreviewAsset) {
                                            setPlayingNodeId(candidate.node.id);
                                            return;
                                        }
                                        onLocate([candidate.node.id]);
                                    }}
                                >
                                    {videoPreviewAsset ? (
                                        <AssetMediaPreview
                                            asset={videoPreviewAsset}
                                            alt={candidate.title}
                                            className="canvas-assistant-compare-thumb-img"
                                            fallback={fallback}
                                            hoverPlayDelayMs={180}
                                        />
                                    ) : candidate.previewUrl || candidate.storageKey ? (
                                        <CachedResourceImage
                                            storageKey={candidate.storageKey}
                                            src={candidate.previewUrl}
                                            alt={candidate.title}
                                            className="canvas-assistant-compare-thumb-img"
                                            loading="lazy"
                                            decoding="async"
                                            fallback={fallback}
                                            loadingFallback={fallback}
                                        />
                                    ) : fallback}
                                    {videoPreviewAsset ? (
                                        <span className="canvas-assistant-compare-play-chip" aria-hidden="true">
                                            <Play size={14} fill="currentColor" />
                                        </span>
                                    ) : null}
                                    <span className="canvas-assistant-compare-badges">
                                        <span className="canvas-assistant-compare-badge">{candidate.versionLabel}</span>
                                        {candidate.isLowResSample ? (
                                            <span className="canvas-assistant-compare-badge">{candidate.qualityLabel || "480p"} 试样</span>
                                        ) : picked ? (
                                            <span className="canvas-assistant-compare-badge">主版本</span>
                                        ) : null}
                                    </span>
                                </button>
                            )}

                            <div className="canvas-assistant-compare-meta">
                                <span className="canvas-assistant-compare-name" title={candidate.title}>{candidate.title}</span>
                                <span className="canvas-assistant-compare-sub" title={subParts.join(" · ")}>
                                    {subParts.join(" · ") || (candidate.kind === "video" ? "视频节点" : "图片节点")}
                                </span>
                            </div>

                            <div className="canvas-assistant-compare-actions">
                                {!readOnly && onPickCandidate ? (
                                    <Button
                                        size="small"
                                        type={candidate.isLowResSample ? "primary" : "default"}
                                        disabled={disabled}
                                        icon={candidate.isLowResSample ? <Sparkles size={13} /> : <Check size={13} />}
                                        onClick={() => onPickCandidate(candidate, primaryAction)}
                                    >
                                        {primaryLabel}
                                    </Button>
                                ) : null}
                                {videoPreviewAsset ? (
                                    <Button
                                        size="small"
                                        type="text"
                                        icon={isPlaying ? <X size={13} /> : <Play size={13} />}
                                        onClick={() => setPlayingNodeId(isPlaying ? null : candidate.node.id)}
                                    >
                                        {isPlaying ? "收起" : "播放"}
                                    </Button>
                                ) : null}
                                <Button
                                    size="small"
                                    type="text"
                                    icon={<LocateFixed size={13} />}
                                    onClick={() => onLocate([candidate.node.id])}
                                >
                                    定位
                                </Button>
                            </div>
                        </article>
                    );
                })}
            </div>
        </section>
    );
}
