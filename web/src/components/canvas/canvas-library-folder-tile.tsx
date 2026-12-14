import { AuthenticatedBackgroundImage } from "@/components/assets/authenticated-media";
import { Dropdown } from "antd";
import { MoreHorizontal } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import { LibraryCardShell } from "@/components/canvas/library-card-shell";
import { isCanvasDragEvent, readDraggedCanvasIds } from "@/lib/canvas/canvas-drag-move";
import { readCanvasLibraryCover } from "@/lib/canvas/canvas-library-cover";
import { cn } from "@/lib/utils";

type CanvasLibraryFolderTileProps = {
    folder: { id: string; name: string; updatedAt: string; coverDataUrl?: string; saveError?: string; unsaved?: boolean };
    canvasCount: number;
    onOpen: () => void;
    onRename: () => void;
    onExport: () => void;
    onDelete: () => void;
    onCoverChange: (dataUrl: string) => void;
    onCoverError: (error: string) => void;
    onDropCanvases?: (ids: string[]) => void;
};

export function CanvasLibraryFolderTile({
    folder,
    canvasCount,
    onOpen,
    onRename,
    onExport,
    onDelete,
    onCoverChange,
    onCoverError,
    onDropCanvases,
}: CanvasLibraryFolderTileProps) {
    const coverInputRef = useRef<HTMLInputElement>(null);
    const [dragOver, setDragOver] = useState(false);
    const chooseCover = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        onCoverError("");
        try {
            onCoverChange(await readCanvasLibraryCover(file));
        } catch (error) {
            onCoverError(error instanceof Error ? error.message : "封面图片读取失败");
        }
    };
    return (
        <LibraryCardShell
            ariaLabel={`打开项目 ${folder.name}`}
            className="libtv-folder-card"
            dropTarget={dragOver}
            onDragOver={(event) => {
                if (!onDropCanvases || !isCanvasDragEvent(event)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (!dragOver) setDragOver(true);
            }}
            onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDragOver(false);
                }
            }}
            onDrop={(event) => {
                if (!onDropCanvases || !isCanvasDragEvent(event)) return;
                event.preventDefault();
                setDragOver(false);
                const ids = readDraggedCanvasIds(event.dataTransfer);
                if (ids.length > 0) onDropCanvases(ids);
            }}
            updatedAt={folder.updatedAt}
            meta={`${canvasCount} 张画布`}
            onOpen={onOpen}
            title={folder.saveError ? `${folder.name} · 保存失败` : folder.unsaved ? `${folder.name} · 未保存` : folder.name}
            cover={<AuthenticatedBackgroundImage src={folder.coverDataUrl} className={cn("libtv-folder-cover-art", folder.coverDataUrl && "has-custom-cover")} style={folder.coverDataUrl ? { backgroundSize: "cover", backgroundPosition: "center" } : undefined} />}
            actions={<>
                <Dropdown
                    trigger={["click"]}
                    placement="bottomRight"
                    overlayClassName="project-library-menu folder-library-menu"
                    menu={{
                        onClick: ({ domEvent }) => domEvent.stopPropagation(),
                        items: [
                            { key: "open", label: "打开", onClick: onOpen },
                            { key: "rename", label: "重命名", onClick: onRename },
                            { key: "cover", label: "更换封面", onClick: () => coverInputRef.current?.click() },
                            { key: "export", label: "导出整个项目", onClick: onExport },
                            { type: "divider" },
                            { key: "delete", danger: true, label: "删除项目", onClick: onDelete },
                        ],
                    }}
                >
                    <button type="button" className="product-icon-button libtv-folder-card-more" aria-label={`${folder.name} 项目操作`} title="更多操作" onClick={(event) => event.stopPropagation()}><MoreHorizontal /></button>
                </Dropdown>
                <input ref={coverInputRef} type="file" accept="image/*" className="hidden" onChange={chooseCover} />
            </>}
        />
    );
}
