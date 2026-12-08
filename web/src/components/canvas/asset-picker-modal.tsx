import { useMemo } from "react";

import { AssetLibraryPickerModal, type AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { useExternalAssetSources } from "@/hooks/use-external-asset-sources";
import { ASSET_CATEGORY_LABELS, normalizeAssetCategory } from "@/lib/asset-category";
import { entityAssetSearchText, entityCardCover, entityCategoryLabel, normalizeEntityCategory } from "@/lib/entity-card";
import { externalAssetToInsertPayload, localAssetToInsertPayload, type InsertAssetPayload, type InsertableAsset } from "@/lib/canvas/asset-insert-payload";
import { isWorkspacePersonalLibraryAsset } from "@/services/workspace-asset-read";
import { useAssetStore } from "@/stores/use-asset-store";

export { externalAssetToInsertPayload, localAssetToInsertPayload, type InsertAssetPayload };

type Props = {
    open: boolean;
    multiple?: boolean;
    purpose?: "insert" | "reference";
    onInsert: (payloads: InsertAssetPayload[]) => Promise<void> | void;
    onClose: () => void;
};

const categoryLabels: Record<string, string> = { all: "全部素材", ...ASSET_CATEGORY_LABELS };

export function AssetPickerModal({ open, multiple = true, purpose = "insert", onInsert, onClose }: Props) {
    const assets = useAssetStore((state) => state.assets);
    const externalAssetSources = useExternalAssetSources(open);
    const insertableAssets = useMemo(
        () =>
            assets.filter(
                (asset): asset is InsertableAsset =>
                    asset.status !== "archived" &&
                    (asset.kind === "entity" || asset.kind === "text" || asset.kind === "image" || asset.kind === "video" || asset.kind === "audio") &&
                    isWorkspacePersonalLibraryAsset(asset),
            ),
        [assets],
    );
    const items = useMemo<AssetLibraryPickerItem[]>(
        () => [
            ...insertableAssets.map((asset) => {
                if (asset.kind === "entity") {
                    const category = normalizeEntityCategory(asset.category);
                    const cover = entityCardCover(asset);
                    return {
                        id: asset.id,
                        title: asset.title,
                        category,
                        archived: asset.status === "archived",
                        kindLabel: entityCategoryLabel(category),
                        mediaKind: "entity" as const,
                        folderId: asset.folderId,
                        asset,
                        imageUrl: cover?.url,
                        imageStorageKey: cover?.storageKey,
                        imageFit: "contain" as const,
                        searchText: entityAssetSearchText(asset),
                    };
                }
                return {
                    id: asset.id,
                    title: asset.title,
                    category: normalizeAssetCategory(asset.category),
                    archived: asset.status === "archived",
                    kindLabel: asset.kind === "image" ? "图片" : asset.kind === "video" ? "视频" : asset.kind === "audio" ? "音频" : "文本",
                    mediaKind: asset.kind,
                    folderId: asset.folderId,
                    asset,
                    searchText: (asset.tags || []).join(" "),
                };
            }),
            ...externalAssetSources.items,
        ],
        [externalAssetSources.items, insertableAssets],
    );

    return (
        <AssetLibraryPickerModal
            remoteLibrary
            open={open}
            mediaKinds={["entity", "image", "video", "audio", "text"]}
            items={items}
            categoryLabels={{ ...categoryLabels, ...externalAssetSources.categoryLabels }}
            folders={externalAssetSources.folders}
            externalLoading={externalAssetSources.loading}
            footerNote={externalAssetSources.error || undefined}
            externalUpload={purpose === "insert" ? {
                accept: "image/*",
                description: "写入支持上传的外部素材源",
                canUploadSourceIds: externalAssetSources.sources.filter((source) => source.canUpload).map((source) => source.id),
                onUpload: externalAssetSources.uploadExternalFiles,
            } : undefined}
            multiple={multiple}
            confirmLabel={(count) => `${purpose === "reference" ? "引用已选素材" : "插入已选素材"}${count ? `（${count}）` : ""}`}
            emptyDescription="先在素材库中添加图片、视频、音频或文本。"
            onClose={onClose}
            onConfirm={async (ids, selectedItems) => {
                await onInsert(assetPickerItemsToInsertPayloads(ids, [...items, ...selectedItems]));
                onClose();
            }}
        />
    );
}

export function assetPickerItemsToInsertPayloads(ids: string[], items: AssetLibraryPickerItem[]): InsertAssetPayload[] {
    const itemsById = new Map(items.map((item) => [item.id, item]));
    return ids.map((id) => {
        const pickerItem = itemsById.get(id);
        if (!pickerItem) throw new Error("所选素材已不存在，请重新选择");
        if (pickerItem.external) return externalAssetToInsertPayload(pickerItem.external);
        const asset = pickerItem.asset;
        if (!asset || (asset.kind !== "entity" && asset.kind !== "text" && asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio")) {
            throw new Error(`“${pickerItem.title}”不是可插入画布的素材`);
        }
        return localAssetToInsertPayload(asset);
    });
}
