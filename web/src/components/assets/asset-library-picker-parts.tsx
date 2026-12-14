import { Check, FileText, Image as ImageIcon, Music2, UserRound, Video } from "lucide-react";
import type { ReactNode } from "react";

import { AssetMediaPreview } from "@/components/asset-media-preview";
import { AssetLibraryCard } from "@/components/assets/asset-library-card";
import type { AssetLibraryPickerFolder, AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { LocalMountThumbnail } from "@/components/assets/local-mount-thumbnail";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { assetSupportsTransparency, imageSupportsTransparency } from "@/lib/media-transparency";
import { cn } from "@/lib/utils";
import { isUnsavedWorkspaceAsset } from "@/services/workspace-asset-read";

export function PickerCard({
    item,
    selected,
    onToggle,
}: {
    item: AssetLibraryPickerItem;
    selected: boolean;
    onToggle: () => void;
}) {
    const disabled = Boolean(item.disabledReason);
    const transparentImage = item.asset ? assetSupportsTransparency(item.asset) : imageSupportsTransparency({ url: item.imageUrl });
    return (
        <AssetLibraryCard selected={selected} className={cn("asset-picker-card", disabled && "is-disabled")}>
            <button
                type="button"
                className="asset-picker-card-action"
                onClick={onToggle}
                disabled={disabled}
                aria-pressed={selected}
                title={item.disabledReason || item.title}
            >
                <div className="assets-cover asset-picker-card-media">
                    {item.localMount ? (
                        <LocalMountThumbnail
                            mountId={item.localMount.mountId}
                            item={item.localMount.item}
                            width={512}
                            fallback={<div className="assets-cover-fallback">{kindIcon(item.kindLabel)}</div>}
                        />
                    ) : item.imageUrl || item.imageStorageKey ? (
                        <CachedResourceImage
                            storageKey={item.imageStorageKey}
                            src={item.imageUrl}
                            alt={item.title}
                            loading="lazy"
                            decoding="async"
                            className={cn(item.imageFit === "contain" && "is-contain", transparentImage && "media-alpha-checker")}
                            fallback={<div className="assets-cover-fallback">{kindIcon(item.kindLabel)}</div>}
                        />
                    ) : (
                        <AssetMediaPreview
                            asset={item.asset}
                            alt={item.title}
                            className={transparentImage ? "media-alpha-checker" : undefined}
                            fallback={<div className="assets-cover-fallback">{kindIcon(item.kindLabel)}</div>}
                        />
                    )}
                    <span className="assets-cover-vignette" aria-hidden="true" />
                    <span className="assets-cover-badges" aria-hidden="true">
                        <span className="assets-cover-badge is-kind">{item.kindLabel}</span>
                        {item.external?.item.providerAsset ? (
                            <span className="assets-cover-badge">{item.external.sourceName}</span>
                        ) : item.localMount ? (
                            <span className="assets-cover-badge">{item.localMount.mountName}</span>
                        ) : null}
                    </span>
                    <span className="asset-picker-card-check" aria-hidden="true">
                        <Check />
                    </span>
                    {item.disabledReason ? <span className="asset-picker-card-lock">{item.disabledReason}</span> : null}
                </div>
                <div className="asset-picker-card-copy">
                    <strong>{item.title || "未命名素材"}</strong>
                    {item.description ? <span>{item.description}</span> : null}
                    {item.asset && isUnsavedWorkspaceAsset(item.asset) ? <span>未保存</span> : null}
                </div>
            </button>
        </AssetLibraryCard>
    );
}

function collectDescendantFolderIds(folders: AssetLibraryPickerFolder[], rootId: string): Set<string> {
    const ids = new Set<string>([rootId]);
    let added = true;
    while (added) {
        added = false;
        for (const folder of folders) {
            if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
                ids.add(folder.id);
                added = true;
            }
        }
    }
    return ids;
}

export function renderPickerFolders(
    folders: AssetLibraryPickerFolder[],
    items: AssetLibraryPickerItem[],
    selectedId: string,
    onSelect: (folderId: string) => void,
    parentId = "",
    depth = 0,
    visited: ReadonlySet<string> = new Set(),
    folderCounts?: Record<string, number>,
): ReactNode {
    if (depth >= 8) return null;
    return folders
        .filter((folder) => (folder.parentId || "") === parentId && !visited.has(folder.id))
        .map((folder) => {
            const nextVisited = new Set(visited).add(folder.id);
            const scopeIds = collectDescendantFolderIds(folders, folder.id);
            const count = folderCounts
                ? [...scopeIds].reduce((sum, id) => sum + (folderCounts[id] ?? 0), 0)
                : items.filter((item) => item.folderId && scopeIds.has(item.folderId)).length;
            return (
                <span key={folder.id} className="contents">
                    <button
                        type="button"
                        className={cn("assets-filter-item", selectedId === folder.id && "is-active")}
                        aria-pressed={selectedId === folder.id}
                        onClick={() => onSelect(folder.id)}
                        style={{ paddingLeft: `calc(var(--space-3) + ${depth} * var(--space-3))` }}
                    >
                        <span className="assets-filter-item-label" title={folder.name}>
                            {folder.name}
                        </span>
                        <span className="assets-filter-count">{count}</span>
                    </button>
                    {renderPickerFolders(folders, items, selectedId, onSelect, folder.id, depth + 1, nextVisited, folderCounts)}
                </span>
            );
        });
}

function kindIcon(label: string): ReactNode {
    if (label.includes("角色")) return <UserRound />;
    if (label.includes("视频")) return <Video />;
    if (label.includes("音频")) return <Music2 />;
    if (label.includes("文本")) return <FileText />;
    return <ImageIcon />;
}
