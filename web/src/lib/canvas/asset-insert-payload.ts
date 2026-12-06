import { entityAssetToInsertPayload } from "@/lib/entity-card";
import type { ExternalAssetPickerReference } from "@/lib/plugins/plugin-types";
import {
    externalAssetCanonicalId,
    normalizeProviderExternalAssetRef,
    type ProviderExternalAssetRef,
} from "@/lib/provider-external-assets";
import type { Asset, EntityCategory } from "@/stores/use-asset-store";

export type InsertableAsset = Extract<Asset, { kind: "text" | "image" | "video" | "audio" | "entity" }>;

export type InsertAssetPayload =
    | { kind: "text"; content: string; title: string; assetId?: string }
    | { kind: "image"; dataUrl: string; title: string; url?: string; storageKey?: string; width?: number; height?: number; bytes?: number; mimeType?: string; assetId?: string; providerAsset?: ProviderExternalAssetRef }
    | { kind: "video"; url: string; title: string; storageKey?: string; width?: number; height?: number; durationMs?: number; hasAudio?: boolean; bytes?: number; mimeType?: string; assetId?: string; providerAsset?: ProviderExternalAssetRef }
    | { kind: "audio"; url: string; title: string; storageKey?: string; durationMs?: number; bytes?: number; mimeType?: string; assetId?: string; providerAsset?: ProviderExternalAssetRef }
    | {
          kind: "character";
          entityCategory?: EntityCategory;
          representationCount?: number;
          entityVersion?: number;
          entityLocked?: boolean;
          entityProjectExclusive?: boolean;
          title: string;
          assetId: string;
          versionId: string;
          prompt: string;
          aliases: string[];
          definition: Record<string, unknown>;
          coverUrl?: string;
          storageKey?: string;
          visualStatus: string;
          voiceStatus: string;
          voiceName?: string;
          voiceProfile?: { name: string; provider: string; language: string; timbre: string };
          voiceInstructions?: string;
      };

export function localAssetToInsertPayload(asset: InsertableAsset): InsertAssetPayload {
    if (asset.kind === "entity") return entityAssetToInsertPayload(asset);
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title, assetId: asset.id };
    if (asset.kind === "audio") return { kind: "audio", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, durationMs: asset.data.durationMs, bytes: asset.data.bytes, mimeType: asset.data.mimeType, assetId: asset.id };
    if (asset.kind === "video") {
        return {
            kind: "video",
            url: asset.data.url,
            storageKey: asset.data.storageKey,
            title: asset.title,
            width: asset.data.width,
            height: asset.data.height,
            durationMs: asset.data.durationMs,
            hasAudio: asset.data.hasAudio,
            bytes: asset.data.bytes,
            mimeType: asset.data.mimeType,
            assetId: asset.id,
        };
    }
    return { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title, width: asset.data.width, height: asset.data.height, bytes: asset.data.bytes, mimeType: asset.data.mimeType, assetId: asset.id };
}

export function externalAssetToInsertPayload(reference: ExternalAssetPickerReference): InsertAssetPayload {
    const item = reference.item;
    const providerAsset = normalizeProviderExternalAssetRef(item.providerAsset, {
        sourceId: reference.sourceId,
        sourceName: reference.sourceName,
    });
    const fileUrl = item.fileUrl?.trim() || "";
    const previewUrl = item.thumbnailUrl?.trim() || fileUrl;
    if (!providerAsset && !fileUrl) {
        throw new Error(`“${item.title}”缺少可用原文件地址，不能仅凭缩略图插入；请先在${reference.sourceName || "外部素材库"}中确认素材可用`);
    }
    const mediaUrl = providerAsset ? previewUrl : fileUrl;
    const assetId = externalAssetCanonicalId(reference.sourceId, item.id);
    if (item.kind === "image") {
        return {
            kind: "image",
            dataUrl: mediaUrl,
            url: mediaUrl,
            title: item.title || "素材图片",
            width: item.width,
            height: item.height,
            bytes: item.bytes,
            mimeType: item.mimeType,
            assetId,
            ...(providerAsset ? { providerAsset } : {}),
        };
    }
    if (item.kind === "video") {
        return {
            kind: "video",
            url: mediaUrl,
            title: item.title,
            width: item.width,
            height: item.height,
            bytes: item.bytes,
            mimeType: item.mimeType,
            assetId,
            ...(providerAsset ? { providerAsset } : {}),
        };
    }
    if (item.kind === "audio") {
        return {
            kind: "audio",
            url: mediaUrl,
            title: item.title,
            bytes: item.bytes,
            mimeType: item.mimeType,
            assetId,
            ...(providerAsset ? { providerAsset } : {}),
        };
    }
    throw new Error(`“${item.title}”不是可插入画布的媒体文件`);
}
