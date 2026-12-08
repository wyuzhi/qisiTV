import type { CanvasColorGrade } from "@/lib/canvas/canvas-color-grade";
import type { ProviderExternalAssetRef } from "@/lib/provider-external-assets";

export type ReferenceImage = {
    id: string;
    sourceNodeId?: string;
    name: string;
    type: string;
    dataUrl: string;
    url?: string;
    storageKey?: string;
    bytes?: number;
    width?: number;
    height?: number;
    // 绑定素材录入的火山方舟素材 ID。方舟视频渠道生成时会优先改写为
    // asset:// 引用，跳过上传同步；其他渠道与本地回退路径忽略此字段。
    arkAssetId?: string;
    // 来自外部供应商素材库的原生引用（如 asset://...）；仅在兼容渠道透传，不兼容渠道提交前拦截。
    providerAsset?: ProviderExternalAssetRef;
    // 参考图的来源：需要在真正生成时才落地成资源的那几类。
    // 判别字段是 kind——新增一类时，canvas-node-generation 里的分派也要跟着加分支，
    // 漏了会静默按普通图片处理（dataUrl 为空 → 参考图丢失）。
    source?:
        | {
            kind: "drawing";
            drawingId: string;
            revision: number;
            shapeCount: number;
        }
        | {
            kind: "colorgrade";
            /** 上游源图地址 */
            url: string;
            /** 上游受保护资源键（桌面端导出时需走鉴权读取） */
            storageKey?: string;
            grade: CanvasColorGrade;
        };
};
