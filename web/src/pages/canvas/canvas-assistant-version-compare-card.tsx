import { Button } from "antd";
import { Check, Film, Image as ImageIcon, LocateFixed, Sparkles } from "lucide-react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import type { AssistantCompareCandidate, AssistantTurnComparisonGroup } from "./canvas-assistant-version-compare";
import "./canvas-assistant-version-compare.css";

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
    const isSample = group.mode === "sample";
    const single = group.candidates.length === 1;
    const title = isSample
        ? single ? "试样结果已就绪" : "试样与多版本对比"
        : `对比并选择定稿（${group.candidates.length} 版）`;
    const hint = isSample
        ? "确认画面和动作方向满意后，可直接升清精出"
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
                            data-candidate-node-id={candidate.node.id}
                        >
                            <button
                                type="button"
                                className="canvas-assistant-compare-thumb-btn"
                                aria-label={`定位查看 ${candidate.title}`}
                                onClick={() => onLocate([candidate.node.id])}
                            >
                                {candidate.previewUrl || candidate.storageKey ? (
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
                                <span className="canvas-assistant-compare-badges">
                                    <span className="canvas-assistant-compare-badge">{candidate.versionLabel}</span>
                                    {candidate.isLowResSample ? (
                                        <span className="canvas-assistant-compare-badge">{candidate.qualityLabel || "480p"} 试样</span>
                                    ) : picked ? (
                                        <span className="canvas-assistant-compare-badge">主版本</span>
                                    ) : null}
                                </span>
                            </button>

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
