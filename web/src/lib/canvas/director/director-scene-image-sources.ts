import { entityCardCover, entityCardRepresentations, normalizeEntityCategory } from "@/lib/entity-card";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { Asset, ImageAsset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function resolveImageSourceUrl(url?: string, storageKey?: string): string {
    const cleanUrl = url?.trim() || "";
    if (cleanUrl) return cleanUrl;
    const resourceId = resourceIdFromStorageKey(storageKey);
    return resourceId ? resourceFileUrl(resourceId) : "";
}

/**
 * Project canonical library image assets AND environment Scene Cards with a usable cover/primary image
 * into selectable Director Stage image scene sources.
 */
export function buildDirectorSceneImageAssets(assets: readonly Asset[]): ImageAsset[] {
    const out: ImageAsset[] = [];
    for (const asset of assets) {
        if (asset.status === "archived") continue;
        if (asset.kind === "image") {
            const storageKey = asset.data.storageKey?.trim() || undefined;
            const url = resolveImageSourceUrl(asset.data.dataUrl || asset.coverUrl, storageKey);
            if (!url) continue;
            if (url === asset.data.dataUrl) {
                out.push(asset);
            } else {
                out.push({
                    ...asset,
                    coverUrl: asset.coverUrl || url,
                    data: {
                        ...asset.data,
                        dataUrl: url,
                        ...(storageKey ? { storageKey } : {}),
                    },
                });
            }
            continue;
        }
        if (asset.kind === "entity" && !asset.primaryVersionId && normalizeEntityCategory(asset.category) === "environment") {
            const primaryRep = entityCardRepresentations(asset)[0];
            const cover = entityCardCover(asset);
            const resourceId = cover?.resourceId?.trim() || primaryRep?.resourceId?.trim() || resourceIdFromStorageKey(cover?.storageKey || primaryRep?.storageKey);
            const storageKey = cover?.storageKey?.trim() || primaryRep?.storageKey?.trim() || (resourceId ? resourceStorageKey(resourceId) : undefined);
            const url = resolveImageSourceUrl(cover?.url || primaryRep?.url || asset.coverUrl, storageKey);
            if (!url) continue;
            out.push({
                id: asset.id,
                kind: "image",
                title: asset.title,
                coverUrl: url,
                tags: Array.isArray(asset.tags) ? asset.tags : [],
                folderId: asset.folderId,
                category: asset.category,
                status: asset.status,
                source: asset.source,
                note: asset.note,
                createdAt: asset.createdAt,
                updatedAt: asset.updatedAt,
                data: {
                    dataUrl: url,
                    ...(storageKey ? { storageKey } : {}),
                    width: primaryRep?.width ?? 0,
                    height: primaryRep?.height ?? 0,
                    bytes: 0,
                    mimeType: "image/png",
                },
            });
        }
    }
    return out;
}

/**
 * Collect both canvas Image nodes (with content or storageKey) and canvas-placed Scene Card nodes
 * (`workflowKind === "character" && entityCategory === "environment"`) for Director Stage scene import.
 */
export function buildDirectorCanvasImageNodes(nodes: readonly CanvasNodeData[]): CanvasNodeData[] {
    const out: CanvasNodeData[] = [];
    for (const node of nodes) {
        const meta = node.metadata;
        if (meta?.workflowKind === "character") {
            if (normalizeEntityCategory(meta.entityCategory) !== "environment") continue;
            const storageKey = meta.storageKey?.trim() || undefined;
            const coverUrl = resolveImageSourceUrl(meta.characterCoverUrl, storageKey);
            if (!coverUrl) continue;
            out.push({
                ...node,
                metadata: {
                    ...meta,
                    content: coverUrl,
                    ...(storageKey ? { storageKey } : {}),
                },
            });
            continue;
        }
        if (node.type !== CanvasNodeType.Image) continue;
        const storageKey = meta?.storageKey?.trim() || undefined;
        const url = resolveImageSourceUrl(meta?.content, storageKey);
        if (!url) continue;
        if (meta?.content === url) {
            out.push(node);
        } else {
            out.push({
                ...node,
                metadata: {
                    ...meta,
                    content: url,
                    ...(storageKey ? { storageKey } : {}),
                },
            });
        }
    }
    return out;
}
