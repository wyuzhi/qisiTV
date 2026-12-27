import { useEffect, useState } from "react";

import { CanvasToolNotice, lazyCanvasDialog } from "@/components/canvas/lazy-canvas-tool";

import type { CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import type { CanvasNodeData } from "@/types/canvas";
import { ownedResourceStorageKey, renderableMediaUrl } from "@/services/api/resources";
import { resolveImageUrl } from "@/services/image-storage";

const CanvasNodeUpscaleDialog = lazyCanvasDialog("调整尺寸", () => import("@/components/canvas/canvas-node-upscale-dialog").then(module => module.CanvasNodeUpscaleDialog));

type CanvasProjectMediaDialogsProps = {
    upscaleNode: CanvasNodeData | null;
    onCloseUpscale: () => void;
    onUpscale: (node: CanvasNodeData, params: CanvasImageUpscaleParams) => void;
};

export function CanvasProjectMediaDialogs({ upscaleNode, onCloseUpscale, onUpscale }: CanvasProjectMediaDialogsProps) {
    if (!upscaleNode) return null;
    return <UpscaleSource key={upscaleNode.id} node={upscaleNode} onClose={onCloseUpscale} onConfirm={params => onUpscale(upscaleNode, params)} />;
}

function UpscaleSource({ node, onClose, onConfirm }: {
    node: CanvasNodeData;
    onClose: () => void;
    onConfirm: (params: CanvasImageUpscaleParams) => void;
}) {
    const content = node.metadata?.content || "";
    const storageKey = ownedResourceStorageKey(node.metadata?.storageKey, content);
    const [source, setSource] = useState<{ storageKey: string; content: string; url: string }>();

    useEffect(() => {
        if (!storageKey) return;
        let active = true;
        const accept = (url: string) => {
            if (active) setSource({ storageKey, content, url: url || renderableMediaUrl(content) });
        };
        void resolveImageUrl(storageKey, content, { cacheMiss: true, renderable: true }).then(accept, () => accept(""));
        return () => { active = false; };
    }, [content, storageKey]);

    // 节点 ID 可能不变，原图已切换。只显示与当前原件匹配的结果。
    const resolved = source?.storageKey === storageKey && source.content === content ? source.url : undefined;
    const url = storageKey ? resolved : renderableMediaUrl(content);
    if (!url) {
        return (
            <CanvasToolNotice
                title="调整尺寸"
                errorMessage={url === "" ? "无法读取原图。请检查项目文件夹的访问权限，或重新导入图片。" : undefined}
                onClose={onClose}
            />
        );
    }
    return <CanvasNodeUpscaleDialog dataUrl={url} open onClose={onClose} onConfirm={onConfirm} />;
}
