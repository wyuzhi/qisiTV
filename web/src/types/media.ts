import type { ProviderExternalAssetRef } from "@/lib/provider-external-assets";

export type ReferenceVideo = {
    id: string;
    name: string;
    type: string;
    url: string;
    storageKey?: string;
    bytes?: number;
    width?: number;
    height?: number;
    durationMs?: number;
    providerAsset?: ProviderExternalAssetRef;
};

export type ReferenceAudio = {
    id: string;
    sourceNodeId?: string;
    name: string;
    type: string;
    url: string;
    storageKey?: string;
    bytes?: number;
    durationMs?: number;
    providerAsset?: ProviderExternalAssetRef;
    /** 若由参考视频切为「仅引用声音」，在提交前按此视频提取纯音轨并替换上方媒体字段。 */
    extractFromVideo?: ReferenceVideo;
};
