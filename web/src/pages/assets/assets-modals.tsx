import type { RefObject } from "react";
import { Input, Select } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";

import { AssetDrawer } from "@/components/assets/asset-detail-drawer";
import { EntityCardModal } from "@/components/assets/entity-card-modal";
import type { AssetFolder } from "@/services/api/workspace-data";
import type { EntityAsset, EntityCategory } from "@/stores/use-asset-store";
import type { LibraryAsset } from "./assets-shared";

export function AssetsLibraryModals({
    previewAsset,
    onClosePreview,
    onCopyAssetText,
    onDownloadAsset,
    entityModal,
    initialFolderId,
    onCloseEntityModal,
    folderEditor,
    folderSaving,
    folderName,
    folderParentId,
    rootFolders,
    onFolderNameChange,
    onFolderParentIdChange,
    onCancelFolder,
    onSaveFolder,
    batchDeleteOpen,
    deletePending,
    deleteInFlight,
    selectedAssetsCount,
    onCancelBatchDelete,
    onConfirmBatchDelete,
}: {
    previewAsset: LibraryAsset | null;
    onClosePreview: () => void;
    onCopyAssetText: (asset: LibraryAsset) => Promise<void>;
    onDownloadAsset: (asset: LibraryAsset) => void;
    entityModal: { mode: "create"; category: EntityCategory } | { mode: "edit"; asset: EntityAsset } | null;
    initialFolderId?: string;
    onCloseEntityModal: () => void;
    folderEditor: AssetFolder | "new" | null;
    folderSaving: boolean;
    folderName: string;
    folderParentId: string;
    rootFolders: AssetFolder[];
    onFolderNameChange: (value: string) => void;
    onFolderParentIdChange: (value: string) => void;
    onCancelFolder: () => void;
    onSaveFolder: () => Promise<void>;
    batchDeleteOpen: boolean;
    deletePending: boolean;
    deleteInFlight: RefObject<boolean>;
    selectedAssetsCount: number;
    onCancelBatchDelete: () => void;
    onConfirmBatchDelete: () => Promise<void>;
}) {
    return (
        <>
            <AssetDrawer asset={previewAsset} onClose={onClosePreview} onCopy={onCopyAssetText} onDownload={onDownloadAsset} />

            <EntityCardModal
                open={Boolean(entityModal)}
                mode={entityModal?.mode || "create"}
                asset={entityModal?.mode === "edit" ? entityModal.asset : null}
                initialCategory={entityModal?.mode === "create" ? entityModal.category : "character"}
                initialFolderId={initialFolderId}
                onClose={onCloseEntityModal}
            />

            <AppModal
                className="library-modal library-confirm-modal assets-folder-create-modal"
                title={folderParentId ? "新建子分类" : "新建分类"}
                open={folderEditor === "new"}
                confirmLoading={folderSaving}
                onCancel={() => { if (!folderSaving) onCancelFolder(); }}
                onOk={() => void onSaveFolder()}
                okButtonProps={{ className: "assets-folder-create-confirm" }}
                okText="保存"
                cancelText="取消"
            >
                <div className="grid gap-3">
                    <label className="grid gap-1">
                        <span className="text-xs text-foreground/65">分类名称</span>
                        <Input autoFocus value={folderName} maxLength={40} placeholder="例如：雨夜短剧、主角定妆" onChange={(event) => onFolderNameChange(event.target.value)} onPressEnter={() => void onSaveFolder()} />
                    </label>
                    {rootFolders.length > 0 ? (
                        <label className="grid gap-1">
                            <span className="text-xs text-foreground/65">上级分类（最多支持两级目录）</span>
                            <Select
                                aria-label="上级分类"
                                value={folderParentId}
                                options={[
                                    { label: "作为一级分类（根目录）", value: "" },
                                    ...rootFolders.map((folder) => ({ label: folder.name, value: folder.id })),
                                ]}
                                onChange={(val) => onFolderParentIdChange(val || "")}
                            />
                        </label>
                    ) : null}
                </div>
            </AppModal>

            <AppModal
                className="library-modal library-confirm-modal"
                title="永久删除素材"
                open={batchDeleteOpen}
                onCancel={() => { if (!deleteInFlight.current) onCancelBatchDelete(); }}
                onOk={() => void onConfirmBatchDelete()}
                confirmLoading={deletePending}
                okText="永久删除"
                okButtonProps={{ danger: true, disabled: !selectedAssetsCount }}
                cancelButtonProps={{ disabled: deletePending }}
                cancelText="取消"
            >
                删除已选择的 {selectedAssetsCount} 个素材后将无法恢复。仍被画布或任务引用的文件会保留，其余文件将同步清理。
            </AppModal>
        </>
    );
}
