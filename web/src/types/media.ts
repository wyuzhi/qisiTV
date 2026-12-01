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
};
