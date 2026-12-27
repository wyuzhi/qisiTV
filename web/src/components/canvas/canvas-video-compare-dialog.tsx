import { Button } from "antd";
import { ArrowLeft } from "lucide-react";
import { lazyCanvasTool, CanvasToolError } from "./lazy-canvas-tool";

import { AppModal } from "@/components/ui/product/app-modal";
import type { CanvasNodeData } from "@/types/canvas";

const Comparison = lazyCanvasTool(
    () => import("./canvas-video-comparison").then(module => module.default),
    (_, retry) => retry ? <CanvasToolError retry={retry} title="对比工具" /> : <div role="status">正在打开对比工具…</div>,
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
            <Comparison sources={sources} onSetPrimary={onSetPrimary} />
        </AppModal>
    );
}
