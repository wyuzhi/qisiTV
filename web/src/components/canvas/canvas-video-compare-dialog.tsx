import { Button } from "antd";
import { ArrowLeft } from "lucide-react";
import { lazy, Suspense } from "react";

import { AppModal } from "@/components/ui/product/app-modal";
import type { CanvasNodeData } from "@/types/canvas";

const Comparison = lazy(() =>
    import("./canvas-video-comparison").catch(() => ({
        default: () => <p role="alert">对比工具加载失败。请先确认画布已保存，再刷新网页重试。</p>,
    })),
);

export function CanvasVideoCompareDialog({ sources, onClose, onBack, onSetPrimary }: { sources: CanvasNodeData[]; onClose: () => void; onBack?: () => void; onSetPrimary?: (nodeId: string) => void }) {
    return (
        <AppModal
            title={
                <div className="flex flex-wrap items-center gap-2 pe-6">
                    {onBack && (
                        <Button type="text" icon={<ArrowLeft className="size-4" />} onClick={onBack}>
                            版本列表
                        </Button>
                    )}
                    <span>同步对比视频</span>
                </div>
            }
            open
            width={1180}
            footer={null}
            onCancel={onClose}
            styles={{ body: { maxHeight: "calc(100dvh - 132px)", overflowY: "auto", overscrollBehavior: "contain" } }}
        >
            <Suspense fallback={<div role="status">正在打开对比工具…</div>}>
                <Comparison sources={sources} onSetPrimary={onSetPrimary} />
            </Suspense>
        </AppModal>
    );
}
