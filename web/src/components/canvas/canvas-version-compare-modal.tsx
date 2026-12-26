import { Button } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { Check, Columns2, Star } from "lucide-react";
import { useState } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { CanvasVideoCompareDialog } from "@/components/canvas/canvas-video-compare-dialog";
import { canvasThemes } from "@/lib/canvas-theme";
import { comparisonSources } from "@/lib/canvas/canvas-video-comparison";
import { CanvasVideoPoster } from "@/components/canvas/canvas-video-poster";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export function CanvasVersionCompareModal({ open, versions, onClose, onSetPrimary, onFocus }: { open: boolean; versions: CanvasNodeData[]; onClose: () => void; onSetPrimary: (nodeId: string) => void; onFocus: (nodeId: string) => void }) {
    const theme = canvasThemes[useActiveTheme()];
    const [comparing, setComparing] = useState(false);
    const videos = comparisonSources(versions);
    if (open && comparing && videos.length >= 2) {
        return <CanvasVideoCompareDialog sources={videos} onSetPrimary={onSetPrimary} onClose={onClose} onBack={() => setComparing(false)} />;
    }
    const modalWidth = Math.min(1180, Math.max(440, 112 + versions.length * 340));
    return (
        <AppModal title="版本对比" open={open} footer={null} width={modalWidth} onCancel={onClose} styles={{ body: { overflow: "hidden" } }}>
            {videos.length >= 2 && <div className="mb-3"><Button icon={<Columns2 className="size-4" />} onClick={() => setComparing(true)}>同步对比视频</Button></div>}
            <div data-canvas-wheel-scroll className="thin-scrollbar grid max-h-[min(70dvh,calc(100dvh-185px))] grid-flow-col auto-cols-[min(328px,100%)] gap-3 overflow-auto pb-2">
                {versions.map((node) => {
                    const emptyFallback = <span className="grid size-full place-items-center px-4 text-center text-xs" style={{ color: theme.node.muted }}>点击定位到画布节点</span>;
                    return (
                    <article key={node.id} className="overflow-hidden rounded-[var(--r-lg)] border" style={{ borderColor: node.metadata?.versionPrimary ? theme.accent.primary : theme.node.stroke, background: theme.node.panel, boxShadow: node.metadata?.versionPrimary ? "0 0 0 2px " + theme.accent.primarySoft : undefined }}>
                        <div className="flex h-11 items-center justify-between gap-3 border-b px-3" style={{ borderColor: theme.node.stroke }}>
                            <div className="flex min-w-0 flex-1 items-center gap-2"><span className="grid size-7 shrink-0 place-items-center rounded-[var(--r-full)] border text-[var(--node-badge-fs)] font-semibold leading-none" style={{ background: node.metadata?.versionPrimary ? theme.accent.primarySoft : theme.toolbar.itemHover, borderColor: node.metadata?.versionPrimary ? theme.accent.primary : theme.node.stroke, color: node.metadata?.versionPrimary ? theme.accent.primary : theme.node.text }}>{node.metadata?.versionLabel || "-"}</span><span className="min-w-0 truncate text-xs font-semibold" title={node.title}>{node.title}</span></div>
                            {node.metadata?.versionPrimary ? <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[var(--fs-tiny)] font-medium" style={{ color: theme.accent.primary }}><Check className="size-3" />主版本</span> : null}
                        </div>
                        <button type="button" aria-label={`定位到画布节点 ${node.title || node.metadata?.versionLabel || ""}`} className="block h-52 w-full overflow-hidden" style={{ background: theme.node.fill }} onClick={() => onFocus(node.id)}>
                            {node.type === CanvasNodeType.Image && (node.metadata?.content || node.metadata?.storageKey)
                                ? <CachedResourceImage storageKey={node.metadata?.storageKey} src={node.metadata?.content} alt={node.title || "版本图片"} className="size-full object-contain" fallback={emptyFallback} loadingFallback={emptyFallback} />
                                : node.type === CanvasNodeType.Video
                                    ? <CanvasVideoPoster node={node} alt={node.title || "版本视频"} placeholder={emptyFallback} />
                                    : emptyFallback}
                        </button>
                        <div className="space-y-2 p-3 text-[var(--fs-label)]">
                            <Info label="模型" value={node.metadata?.model || "默认模型"} />
                            <Info label="尺寸" value={node.metadata?.size || "默认尺寸"} />
                            <div><div className="whitespace-nowrap opacity-45">提示词</div><div className="mt-1 line-clamp-5 whitespace-pre-wrap break-words leading-5">{node.metadata?.composerContent || node.metadata?.prompt || "未填写"}</div></div>
                            <Button block size="small" className="whitespace-nowrap" type={node.metadata?.versionPrimary ? "default" : "primary"} disabled={node.metadata?.versionPrimary} icon={<Star className="size-3.5" />} onClick={() => onSetPrimary(node.id)}>{node.metadata?.versionPrimary ? "当前主版本" : "设为主版本"}</Button>
                        </div>
                    </article>
                    );
                })}
            </div>
        </AppModal>
    );
}

function Info({ label, value }: { label: string; value: string }) {
    return <div className="flex min-w-0 items-center gap-3"><span className="w-9 shrink-0 whitespace-nowrap opacity-45">{label}</span><span className="min-w-0 flex-1 truncate text-right font-medium" title={value}>{value}</span></div>;
}
