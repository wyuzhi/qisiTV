import { Button } from "antd";
import { Plus } from "lucide-react";
import { useMemo, useState } from "react";

import { AssetLibraryPickerModal, type AssetLibraryPickerItem, type AssetPickerMediaKind } from "@/components/assets/asset-library-picker-modal";
import { EntityCardModal } from "@/components/assets/entity-card-modal";
import { useExternalAssetSources } from "@/hooks/use-external-asset-sources";
import { usePersonalAssetLibrary } from "@/hooks/use-personal-asset-library";
import { externalAssetToInsertPayload, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { compileCharacterReferencePrompt } from "@/lib/canvas/canvas-character-reference";
import { ASSET_CATEGORY_LABELS, normalizeAssetCategory } from "@/lib/asset-category";
import { entityAssetSearchText, entityAssetToInsertPayload, entityCardCover, entityCardHasVoice, entityCardRepresentations, entityCategoryLabel, normalizeEntityCategory } from "@/lib/entity-card";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import type { ProjectAsset, ProjectDetail } from "@/services/api/projects";
import { getWorkspaceAsset } from "@/services/api/workspace-data";
import { isWorkspacePersonalLibraryAsset, usesWorkspaceAssetLibraryApi } from "@/services/workspace-asset-read";
import { useAssetStore, type Asset, type EntityCategory } from "@/stores/use-asset-store";
import type { CanvasNodeData } from "@/types/canvas";

const categoryLabels: Record<string, string> = { all: "全部资产", ...ASSET_CATEGORY_LABELS };
type ProjectPickerItem = { id: string; category: string; folderId?: string; project?: ProjectAsset; character?: ProjectAsset; media?: Asset };

export function CanvasProjectAssetModal({
    open,
    detail,
    canvasId,
    canvasNodes,
    initialCategory = "all",
    initialMediaKind = "all",
    initialFolderId = "all",
    onClose,
    onInsert,
    onInsertFolder,
}: {
    open: boolean;
    detail?: ProjectDetail;
    canvasId?: string;
    canvasNodes?: CanvasNodeData[];
    initialCategory?: string;
    initialMediaKind?: AssetPickerMediaKind | "all";
    initialFolderId?: string;
    onClose: () => void;
    onInsert: (payloads: InsertAssetPayload[]) => Promise<void> | void;
    onInsertFolder?: (folderId: string) => Promise<void> | void;
}) {
    const storeAssets = useAssetStore((state) => state.assets);
    const personalAssets = usePersonalAssetLibrary(open);
    const mediaAssets = useMemo(() => {
        const byId = new Map<string, Asset>();
        for (const item of personalAssets) byId.set(item.id, item);
        for (const item of storeAssets) {
            if (!byId.has(item.id)) byId.set(item.id, item);
        }
        return [...byId.values()];
    }, [personalAssets, storeAssets]);
    const externalAssetSources = useExternalAssetSources(open);
    const [createEntityCategory, setCreateEntityCategory] = useState<EntityCategory | null>(null);
    const items = useMemo<ProjectPickerItem[]>(() => {
        const mediaById = new Map(mediaAssets.map((asset) => [asset.id, asset]));
        const projectItems = (detail?.assets || []).flatMap((asset): ProjectPickerItem[] => {
            if (asset.category === "character" && asset.character) return [{ id: asset.id, category: "character", folderId: asset.folderId, project: asset, character: asset }];
            const media = mediaById.get(asset.id);
            if (media?.status === "archived") return [];
            return asset.mediaType === "model" || asset.mediaType === "entity" ? [] : [{ id: asset.id, category: normalizeAssetCategory(asset.category || media?.category), folderId: asset.folderId, project: asset, media }];
        });
        if (detail) {
            const existingIds = new Set(projectItems.map((item) => item.id));
            const extraEntities = mediaAssets
                .filter((asset) => asset.kind === "entity" && !asset.primaryVersionId && asset.status !== "archived" && !existingIds.has(asset.id))
                .map((media): ProjectPickerItem => ({ id: media.id, category: normalizeEntityCategory(media.category), folderId: media.folderId, media }));
            return [...projectItems, ...extraEntities];
        }
        // 自由画布未关联项目时回退到个人素材库（含统一主体卡：角色卡/场景卡/道具卡）。
        return mediaAssets
            .filter((asset) => asset.kind !== "model" && asset.status !== "archived" && isWorkspacePersonalLibraryAsset(asset))
            .map((media): ProjectPickerItem => ({ id: media.id, category: media.kind === "entity" ? normalizeEntityCategory(media.category) : normalizeAssetCategory(media.category), folderId: media.folderId, media }));
    }, [detail, mediaAssets]);
    const localPickerItems = useMemo<AssetLibraryPickerItem[]>(
        () =>
            items.map((item) => {
                const character = item.character;
                const project = item.project;
                const media = item.media;
                if (media?.kind === "entity") {
                    const entityCategory = normalizeEntityCategory(media.category);
                    const cover = entityCardCover(media);
                    const repCount = entityCardRepresentations(media).length;
                    const hasVoice = entityCardHasVoice(media);
                    return {
                        id: item.id,
                        title: media.title || "未命名主体卡",
                        category: entityCategory,
                        folderId: item.folderId,
                        kindLabel: entityCategoryLabel(entityCategory),
                        mediaKind: "entity" as AssetPickerMediaKind,
                        asset: media,
                        imageUrl: cover?.url,
                        imageStorageKey: cover?.storageKey,
                        imageFit: "contain" as const,
                        description: [
                            repCount > 0 ? `参考图 ${repCount} 张` : "形象待完善",
                            entityCategory === "character" ? (hasVoice ? "声音已绑定" : "声音未绑定") : undefined,
                        ].filter(Boolean).join(" · "),
                        searchText: entityAssetSearchText(media),
                    };
                }
                const coverRepresentation =
                    character?.character?.representations.find((representation) => representation.role === "turnaround_sheet") ||
                    character?.character?.representations.find((representation) => representation.role === "primary") ||
                    character?.character?.representations.find((representation) => representation.role === "front");
                const remoteResourceId = resourceIdFromStorageKey(project?.storageKey);
                // 项目资产可能只有服务端记录、没有本地素材，媒体类型要显式声明，筛选才能覆盖它们。
                const mediaKind = character ? "entity" : pickerMediaKind(media?.kind || project?.mediaType);
                return {
                    id: item.id,
                    title: character?.title || project?.title || media?.title || "未命名资产",
                    category: item.category,
                    folderId: item.folderId,
                    kindLabel: character ? "角色卡" : mediaKind === "video" ? "视频" : mediaKind === "audio" ? "音频" : mediaKind === "text" ? "文本" : "图片",
                    mediaKind,
                    asset: media,
                    imageUrl: coverRepresentation ? resourceFileUrl(coverRepresentation.resourceId) : project?.mediaType === "image" && remoteResourceId ? resourceFileUrl(remoteResourceId) : undefined,
                    imageStorageKey: coverRepresentation ? `resource:${coverRepresentation.resourceId}` : undefined,
                    imageFit: character ? "contain" : "cover",
                    description: character ? `${character.character?.visualStatus === "ready" ? "形象就绪" : "形象待完善"} · ${character.character?.voiceStatus === "ready" ? "声音已绑定" : "声音未绑定"}` : project?.previewText,
                    searchText: [media?.tags?.join(" ") || "", project?.previewText || ""].join(" "),
                };
            }),
        [items],
    );
    const pickerItems = useMemo<AssetLibraryPickerItem[]>(() => [...localPickerItems, ...externalAssetSources.items], [externalAssetSources.items, localPickerItems]);
    const pickerFolders = useMemo(
        () => [
            ...(detail?.assetFolders || []).map((folder) => ({ id: folder.id, parentId: folder.parentId, name: folder.name })),
            ...externalAssetSources.folders,
        ],
        [detail?.assetFolders, externalAssetSources.folders],
    );

    return (
        <>
        <AssetLibraryPickerModal
            remoteLibrary={!detail && usesWorkspaceAssetLibraryApi()}
            open={open}
            mediaKinds={["entity", "image", "video", "audio", "text"]}
            initialMediaKind={initialMediaKind}
            items={pickerItems}
            categoryLabels={{ ...categoryLabels, ...externalAssetSources.categoryLabels }}
            initialCategory={initialCategory}
            initialFolderId={initialFolderId}
            folders={pickerFolders}
            externalLoading={externalAssetSources.loading}
            folderActionSource="local"
            title={detail ? "项目资产与主体卡" : "主体卡与个人资产"}
            confirmLabel={(count) => `引入已选资产${count ? `（${count}）` : ""}`}
            emptyTitle="此分类没有可引用资产"
            emptyDescription={detail ? "先新建主体卡，或在项目中完成素材关联。" : "可直接新建角色卡 / 场景卡 / 道具卡，或从素材库添加。"}
            footerNote={externalAssetSources.error || "主体卡支持在画布放置，也可直接在提示词中输入 @ 引用"}
            extraFooterActions={
                <Button
                    icon={<Plus className="size-3.5" />}
                    onClick={() => setCreateEntityCategory(initialCategory === "environment" || initialCategory === "prop" ? initialCategory : "character")}
                >
                    新建主体卡
                </Button>
            }
            onFolderAction={
                detail && onInsertFolder
                    ? async (folderId) => {
                          await onInsertFolder(folderId);
                          onClose();
                      }
                    : undefined
            }
            onClose={onClose}
            onConfirm={async (ids, selectedItems) => {
                const selectedById = new Map(selectedItems.map((entry) => [entry.id, entry]));
                const payloads = await Promise.all(
                    ids.map(async (id) => {
                        const external = externalAssetSources.items.find((item) => item.id === id)?.external || selectedById.get(id)?.external;
                        if (external) return externalAssetToInsertPayload(external);
                        const item = items.find((candidate) => candidate.id === id);
                        if (item) {
                            if (item.media || item.character || !item.project) return toInsertPayload(item);
                            const { asset } = await getWorkspaceAsset(item.project.id);
                            return toInsertPayload({ ...item, media: asset });
                        }
                        const remoteAsset = selectedById.get(id)?.asset || (await getWorkspaceAsset(id)).asset;
                        return toInsertPayload({ id, category: normalizeAssetCategory(remoteAsset.category), media: remoteAsset });
                    }),
                );
                if (!payloads.length) return;
                await onInsert(payloads);
                onClose();
            }}
        />
        <EntityCardModal
            open={Boolean(createEntityCategory)}
            mode="create"
            initialCategory={createEntityCategory || "character"}
            defaultCanvasId={canvasId}
            defaultProjectName={detail?.project?.name || ""}
            canvasNodes={canvasNodes}
            onClose={() => setCreateEntityCategory(null)}
            onSaved={(saved) => {
                void onInsert([entityAssetToInsertPayload(saved)]);
                onClose();
            }}
        />
        </>
    );
}

function pickerMediaKind(value?: string): AssetPickerMediaKind {
    return value === "video" || value === "audio" || value === "text" ? value : "image";
}

function toInsertPayload(item: ProjectPickerItem): InsertAssetPayload {
    if (item.character?.character) {
        return projectCharacterToInsertPayload(item.character);
    }
    const asset = item.media;
    const project = item.project;
    if (!asset && project) {
        const resourceId = resourceIdFromStorageKey(project.storageKey);
        const remoteUrl = resourceId ? resourceFileUrl(resourceId) : "";
        if (project.mediaType === "text" && project.previewText) return { kind: "text", content: project.previewText, title: project.title, assetId: project.id };
        if (project.mediaType === "video" && remoteUrl) return { kind: "video", url: remoteUrl, storageKey: project.storageKey, title: project.title, assetId: project.id };
        if (project.mediaType === "audio" && remoteUrl) return { kind: "audio", url: remoteUrl, storageKey: project.storageKey, title: project.title, assetId: project.id };
        if (project.mediaType === "image" && remoteUrl) return { kind: "image", dataUrl: remoteUrl, storageKey: project.storageKey, title: project.title, assetId: project.id };
        throw new Error(`“${project.title}”缺少可读取的内容`);
    }
    if (!asset) throw new Error("项目资产不可用");
    if (asset.kind === "entity") return entityAssetToInsertPayload(asset);
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title, assetId: asset.id };
    if (asset.kind === "video")
        return {
            kind: "video",
            url: projectAssetMediaUrl(asset.data.storageKey, asset.data.url),
            storageKey: asset.data.storageKey,
            title: asset.title,
            width: asset.data.width,
            height: asset.data.height,
            durationMs: asset.data.durationMs,
            bytes: asset.data.bytes,
            mimeType: asset.data.mimeType,
            assetId: asset.id,
        };
    if (asset.kind === "audio")
        return {
            kind: "audio",
            url: projectAssetMediaUrl(asset.data.storageKey, asset.data.url),
            storageKey: asset.data.storageKey,
            title: asset.title,
            durationMs: asset.data.durationMs,
            bytes: asset.data.bytes,
            mimeType: asset.data.mimeType,
            assetId: asset.id,
        };
    if (asset.kind === "image")
        return {
            kind: "image",
            dataUrl: projectAssetMediaUrl(asset.data.storageKey, asset.data.dataUrl),
            storageKey: asset.data.storageKey,
            title: asset.title,
            width: asset.data.width,
            height: asset.data.height,
            bytes: asset.data.bytes,
            mimeType: asset.data.mimeType,
            assetId: asset.id,
        };
    throw new Error("当前项目资产不能直接插入画布");
}

function projectAssetMediaUrl(storageKey?: string, fallback = "") {
    const resourceId = resourceIdFromStorageKey(storageKey);
    return resourceId ? resourceFileUrl(resourceId) : fallback;
}

export function projectCharacterToInsertPayload(asset: ProjectAsset): InsertAssetPayload {
    if (!asset.character) throw new Error("项目角色信息不完整");
    const card = asset.character;
    const definition = card.definition;
    const cover =
        card.representations.find((representation) => representation.role === "turnaround_sheet") ||
        card.representations.find((representation) => representation.role === "primary") ||
        card.representations.find((representation) => representation.role === "front");
    return {
        kind: "character",
        title: asset.title,
        assetId: asset.id,
        versionId: card.versionId,
        prompt: compileCharacterReferencePrompt(asset.title, definition),
        aliases: Array.isArray(definition.aliases) ? definition.aliases.filter((alias): alias is string => typeof alias === "string") : [],
        definition,
        coverUrl: cover ? resourceFileUrl(cover.resourceId) : undefined,
        visualStatus: card.visualStatus,
        voiceStatus: card.voiceStatus,
        voiceName: card.voice?.profile.name,
        voiceProfile: card.voice
            ? {
                  name: card.voice.profile.name,
                  provider: card.voice.profile.provider,
                  language: card.voice.profile.language,
                  timbre: card.voice.profile.timbre,
              }
            : undefined,
        voiceInstructions: card.voice?.instructions,
    };
}
