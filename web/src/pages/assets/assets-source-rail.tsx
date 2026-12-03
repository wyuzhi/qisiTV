import { useContext, useMemo, useState } from "react";
import { QueryClientContext, useQuery, type QueryClient } from "@tanstack/react-query";
import { App, Dropdown, Input } from "antd";
import { FolderOpen, HardDrive, History, LibraryBig, MoreHorizontal, PencilLine, Plus, RefreshCw, Trash2 } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { scopedExternalAssetSourceId } from "@/hooks/use-external-asset-sources";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { cn } from "@/lib/utils";
import { useUserStore } from "@/stores/use-user-store";
import {
    createLocalMount,
    deleteLocalMount,
    listLocalMounts,
    LOCAL_MOUNTS_QUERY_KEY,
    renameLocalMount,
    rescanLocalMount,
    type LocalMountView,
} from "@/services/api/local-mounts";
import { chooseLocalMountDirectory, hasLocalMountDirectoryPicker } from "@/services/desktop-runtime";
import "@/styles/local-mounts.css";

type AssetsSourceRailProps = {
    activeTab: "history" | "personal" | "mount" | "external";
    activeMountId?: string;
    activeExternalSourceId?: string;
    generationHistoryCount: number;
    libraryTotal: number;
    onSelectHistory: () => void;
    onSelectPersonal: () => void;
    onSelectMount: (mountId: string) => void;
    onSelectExternalSource?: (sourceId: string) => void;
};

export function AssetsSourceRail(props: AssetsSourceRailProps) {
    const queryClient = useContext(QueryClientContext);
    if (!queryClient) {
        return (
            <aside className="assets-library-source-rail" aria-label="资产来源导航">
                <div className="assets-library-source-rail-inner">
                    <button
                        type="button"
                        className={cn("assets-library-source-rail-item", props.activeTab === "history" && "is-active")}
                        aria-current={props.activeTab === "history" ? "page" : undefined}
                        onClick={props.onSelectHistory}
                    >
                        <span className="assets-library-source-rail-icon"><History className="size-3.5" /></span>
                        <span>生成历史</span>
                        <span className="assets-filter-count">{props.generationHistoryCount}</span>
                    </button>
                    <button
                        type="button"
                        className={cn("assets-library-source-rail-item", props.activeTab === "personal" && "is-active")}
                        aria-current={props.activeTab === "personal" ? "page" : undefined}
                        onClick={props.onSelectPersonal}
                    >
                        <span className="assets-library-source-rail-icon"><FolderOpen className="size-3.5" /></span>
                        <span>个人资产库</span>
                        <span className="assets-filter-count">{props.libraryTotal}</span>
                    </button>
                </div>
            </aside>
        );
    }
    return <ConnectedAssetsSourceRail {...props} queryClient={queryClient} />;
}

export type AddLocalMountActionDeps = {
    desktopPickerAvailable: boolean;
    serverAllowlistEnabled: boolean;
    hasDesktopPicker?: () => boolean;
    chooseDirectory?: () => Promise<string>;
    createMount?: (payload: { dirToken?: string; path?: string; name?: string }) => Promise<LocalMountView>;
    invalidateMounts: () => Promise<unknown>;
    onSelectMount: (mountId: string) => void;
    onOpenServerModal: () => void;
    onOpenGuideModal: () => void;
    onSuccess: (text: string) => void;
    onError: (text: string) => void;
};

export async function triggerAddLocalMountAction({
    desktopPickerAvailable,
    serverAllowlistEnabled,
    hasDesktopPicker = hasLocalMountDirectoryPicker,
    chooseDirectory = chooseLocalMountDirectory,
    createMount = createLocalMount,
    invalidateMounts,
    onSelectMount,
    onOpenServerModal,
    onOpenGuideModal,
    onSuccess,
    onError,
}: AddLocalMountActionDeps): Promise<"desktop_mounted" | "cancelled" | "server_modal" | "guide_modal" | "error"> {
    if (desktopPickerAvailable && hasDesktopPicker()) {
        try {
            const dirToken = await chooseDirectory();
            if (!dirToken) return "cancelled";
            const created = await createMount({ dirToken });
            await invalidateMounts();
            onSuccess(`已只读挂载「${created.name}」`);
            onSelectMount(created.id);
            return "desktop_mounted";
        } catch (error) {
            onError(error instanceof Error ? error.message : "挂载目录失败，请重试");
            return "error";
        }
    }
    if (serverAllowlistEnabled) {
        onOpenServerModal();
        return "server_modal";
    }
    onOpenGuideModal();
    return "guide_modal";
}

function ConnectedAssetsSourceRail({
    activeTab,
    activeMountId = "",
    activeExternalSourceId = "",
    generationHistoryCount,
    libraryTotal,
    onSelectHistory,
    onSelectPersonal,
    onSelectMount,
    onSelectExternalSource,
    queryClient,
}: AssetsSourceRailProps & { queryClient: QueryClient }) {
    const { message } = App.useApp();
    const pluginCenterEnabled = useUserStore((state) => state.features.pluginCenterEnabled);
    const externalEntries = usePluginSlot("assets.source");
    const externalSources = useMemo(
        () => externalEntries.map((entry) => ({
            id: scopedExternalAssetSourceId(entry.pluginId, entry.payload.id),
            name: (entry.payload.name || entry.payload.label || entry.payload.id || "外部素材库").trim(),
            description: entry.payload.description,
        })),
        [externalEntries],
    );

    const mountsQuery = useQuery(
        {
            queryKey: LOCAL_MOUNTS_QUERY_KEY,
            queryFn: ({ signal }) => listLocalMounts(signal),
            staleTime: 15_000,
        },
        queryClient,
    );
    const mounts = mountsQuery.data?.mounts ?? [];
    const desktopPickerAvailable = Boolean(mountsQuery.data?.desktopPickerAvailable);
    const serverAllowlistEnabled = Boolean(mountsQuery.data?.serverAllowlistEnabled);

    const [pickingMount, setPickingMount] = useState(false);
    const [serverModalOpen, setServerModalOpen] = useState(false);
    const [serverPath, setServerPath] = useState("");
    const [serverName, setServerName] = useState("");
    const [serverSubmitting, setServerSubmitting] = useState(false);
    const [guideModalOpen, setGuideModalOpen] = useState(false);

    const [renamingMount, setRenamingMount] = useState<LocalMountView | null>(null);
    const [renameDraft, setRenameDraft] = useState("");
    const [renameSaving, setRenameSaving] = useState(false);

    const [unmountingMount, setUnmountingMount] = useState<LocalMountView | null>(null);
    const [unmounting, setUnmounting] = useState(false);

    const invalidateMounts = () => queryClient.invalidateQueries({ queryKey: LOCAL_MOUNTS_QUERY_KEY });

    const handleAddMountClick = async () => {
        if (pickingMount) return;
        setPickingMount(true);
        try {
            await triggerAddLocalMountAction({
                desktopPickerAvailable,
                serverAllowlistEnabled,
                invalidateMounts,
                onSelectMount,
                onOpenServerModal: () => {
                    setServerPath("");
                    setServerName("");
                    setServerModalOpen(true);
                },
                onOpenGuideModal: () => setGuideModalOpen(true),
                onSuccess: (text) => message.success(text),
                onError: (text) => message.error(text),
            });
        } finally {
            setPickingMount(false);
        }
    };

    const handleCreateServerMount = async () => {
        const trimmedPath = serverPath.trim();
        if (!trimmedPath || serverSubmitting) return;
        setServerSubmitting(true);
        try {
            const created = await createLocalMount({
                path: trimmedPath,
                name: serverName.trim() || undefined,
            });
            await invalidateMounts();
            setServerModalOpen(false);
            setServerPath("");
            setServerName("");
            message.success(`已只读挂载「${created.name}」`);
            onSelectMount(created.id);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "挂载目录失败，请检查路径是否在允许范围内");
        } finally {
            setServerSubmitting(false);
        }
    };

    const handleRescanMount = async (mount: LocalMountView) => {
        try {
            await rescanLocalMount(mount.id);
            await invalidateMounts();
            await queryClient.invalidateQueries({ queryKey: ["local-mounts", "folders", mount.id] });
            await queryClient.invalidateQueries({ queryKey: ["local-mounts", "items", mount.id] });
            message.success(`已开始重新扫描「${mount.name}」`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "重新扫描失败");
        }
    };

    const handleConfirmRename = async () => {
        if (!renamingMount || renameSaving) return;
        const trimmed = renameDraft.trim();
        if (!trimmed) {
            message.warning("请输入目录显示名称");
            return;
        }
        setRenameSaving(true);
        try {
            await renameLocalMount(renamingMount.id, trimmed);
            await invalidateMounts();
            setRenamingMount(null);
            setRenameDraft("");
            message.success("挂载名称已更新");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "重命名失败");
        } finally {
            setRenameSaving(false);
        }
    };

    const handleConfirmUnmount = async () => {
        if (!unmountingMount || unmounting) return;
        const target = unmountingMount;
        setUnmounting(true);
        try {
            await deleteLocalMount(target.id);
            await invalidateMounts();
            queryClient.removeQueries({ queryKey: ["local-mounts", "folders", target.id] });
            queryClient.removeQueries({ queryKey: ["local-mounts", "items", target.id] });
            setUnmountingMount(null);
            message.success(`已移除挂载「${target.name}」`);
            if (activeTab === "mount" && activeMountId === target.id) {
                onSelectPersonal();
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : "移除挂载失败");
        } finally {
            setUnmounting(false);
        }
    };

    return (
        <>
            <aside className="assets-library-source-rail" aria-label="资产来源导航">
                <div className="assets-library-source-rail-inner">
                    <button
                        type="button"
                        className={cn("assets-library-source-rail-item", activeTab === "history" && "is-active")}
                        aria-current={activeTab === "history" ? "page" : undefined}
                        onClick={onSelectHistory}
                    >
                        <span className="assets-library-source-rail-icon"><History className="size-3.5" /></span>
                        <span>生成历史</span>
                        <span className="assets-filter-count">{generationHistoryCount}</span>
                    </button>
                    <button
                        type="button"
                        className={cn("assets-library-source-rail-item", activeTab === "personal" && "is-active")}
                        aria-current={activeTab === "personal" ? "page" : undefined}
                        onClick={onSelectPersonal}
                    >
                        <span className="assets-library-source-rail-icon"><FolderOpen className="size-3.5" /></span>
                        <span>个人资产库</span>
                        <span className="assets-filter-count">{libraryTotal}</span>
                    </button>

                    <div className="local-mount-rail-section" aria-label="本地目录与 NAS 挂载">
                        <div className="local-mount-rail-header">
                            <span className="local-mount-rail-title">本地目录 / NAS</span>
                            <button
                                type="button"
                                className="local-mount-rail-add"
                                aria-label="挂载本地目录"
                                title="只读挂载本地文件夹或 NAS 目录"
                                disabled={pickingMount}
                                onClick={() => void handleAddMountClick()}
                            >
                                <Plus className="size-3" />
                                <span>挂载</span>
                            </button>
                        </div>

                        {mounts.length ? (
                            mounts.map((mount) => {
                                const isActive = activeTab === "mount" && activeMountId === mount.id;
                                const statusClass = mount.scanning
                                    ? "is-scanning"
                                    : mount.online
                                        ? "is-online"
                                        : "is-offline";
                                const statusLabel = mount.scanning ? "扫描中" : mount.online ? "在线" : "离线";
                                return (
                                    <div key={mount.id} className="local-mount-rail-row">
                                        <button
                                            type="button"
                                            className={cn("assets-library-source-rail-item", isActive && "is-active")}
                                            aria-current={isActive ? "page" : undefined}
                                            title={`${mount.name}（${statusLabel}）\n${mount.rootPath}`}
                                            onClick={() => onSelectMount(mount.id)}
                                        >
                                            <span className={cn("local-mount-status-dot", statusClass)} aria-hidden="true" />
                                            <span className="assets-library-source-rail-icon"><HardDrive className="size-3.5" /></span>
                                            <span className="local-mount-rail-name">{mount.name}</span>
                                            <span className="assets-filter-count">{mount.itemCount}</span>
                                        </button>
                                        <Dropdown
                                            trigger={["click"]}
                                            placement="bottomRight"
                                            menu={{
                                                items: [
                                                    {
                                                        key: "rescan",
                                                        icon: <RefreshCw className="size-3.5" />,
                                                        label: "重新扫描",
                                                        onClick: () => void handleRescanMount(mount),
                                                    },
                                                    {
                                                        key: "rename",
                                                        icon: <PencilLine className="size-3.5" />,
                                                        label: "重命名",
                                                        onClick: () => {
                                                            setRenamingMount(mount);
                                                            setRenameDraft(mount.name);
                                                        },
                                                    },
                                                    { type: "divider" },
                                                    {
                                                        key: "unmount",
                                                        danger: true,
                                                        icon: <Trash2 className="size-3.5" />,
                                                        label: "移除挂载",
                                                        onClick: () => setUnmountingMount(mount),
                                                    },
                                                ],
                                            }}
                                        >
                                            <button
                                                type="button"
                                                className="local-mount-rail-more"
                                                aria-label={`管理挂载目录 ${mount.name}`}
                                                title="管理挂载目录"
                                            >
                                                <MoreHorizontal className="size-3.5" />
                                            </button>
                                        </Dropdown>
                                    </div>
                                );
                            })
                        ) : (
                            <p className="local-mount-rail-empty">
                                只读直连本地素材盘或 NAS，不会向源目录写入任何缓存文件。
                            </p>
                        )}
                    </div>

                    <div className="local-mount-rail-section" aria-label="外部素材库">
                        <div className="local-mount-rail-header">
                            <span className="local-mount-rail-title">外部素材库</span>
                            {pluginCenterEnabled ? (
                                <button
                                    type="button"
                                    className="local-mount-rail-add"
                                    title="前往插件中心管理 Eagle 与外部素材库插件"
                                    onClick={() => {
                                        window.dispatchEvent(new CustomEvent("workspace:navigate", { detail: { to: "/plugins" } }));
                                    }}
                                >
                                    <Plus className="size-3" />
                                    <span>插件</span>
                                </button>
                            ) : null}
                        </div>

                        {externalSources.length ? (
                            externalSources.map((source) => {
                                const isActive = activeTab === "external" && activeExternalSourceId === source.id;
                                return (
                                    <button
                                        key={source.id}
                                        type="button"
                                        className={cn("assets-library-source-rail-item", isActive && "is-active")}
                                        aria-current={isActive ? "page" : undefined}
                                        title={source.description || source.name}
                                        onClick={() => onSelectExternalSource?.(source.id)}
                                    >
                                        <span className="assets-library-source-rail-icon"><LibraryBig className="size-3.5" /></span>
                                        <span className="local-mount-rail-name">{source.name}</span>
                                    </button>
                                );
                            })
                        ) : (
                            <p className="local-mount-rail-empty">
                                安装 Eagle 或图库插件后，可在此统一浏览并一键导入个人资产库。
                            </p>
                        )}
                    </div>
                </div>
            </aside>

            <AppModal
                open={serverModalOpen}
                title="挂载服务端允许目录"
                okText="只读挂载"
                cancelText="取消"
                confirmLoading={serverSubmitting}
                okButtonProps={{ disabled: !serverPath.trim() }}
                onCancel={() => {
                    if (!serverSubmitting) setServerModalOpen(false);
                }}
                onOk={() => void handleCreateServerMount()}
            >
                <div className="space-y-3">
                    <p className="text-xs opacity-75">
                        输入位于服务端环境变量 <code>CANVAS_LOCAL_MOUNT_ROOTS</code> 允许范围内的目录绝对路径。BeefTV 仅以只读方式索引媒体文件。
                    </p>
                    <label className="block space-y-1">
                        <span className="text-xs font-medium">目录路径</span>
                        <Input
                            autoFocus
                            value={serverPath}
                            placeholder="例如 /mnt/nas/footage 或 \\\\nas\\media"
                            onChange={(event) => setServerPath(event.target.value)}
                            onPressEnter={() => void handleCreateServerMount()}
                        />
                    </label>
                    <label className="block space-y-1">
                        <span className="text-xs font-medium">显示名称（可选）</span>
                        <Input
                            value={serverName}
                            maxLength={80}
                            placeholder="默认使用文件夹名"
                            onChange={(event) => setServerName(event.target.value)}
                            onPressEnter={() => void handleCreateServerMount()}
                        />
                    </label>
                </div>
            </AppModal>

            <AppModal
                open={guideModalOpen}
                title="如何挂载本地目录或 NAS"
                footer={null}
                onCancel={() => setGuideModalOpen(false)}
            >
                <div className="space-y-2.5 text-sm leading-relaxed">
                    <p>本地目录与 NAS 直连挂载支持零拷贝浏览和按需去重入库，且绝不向源目录写入缓存。</p>
                    <p>
                        当前环境未检测到桌面端原生目录选择器，也未配置服务端挂载白名单。请在 BeefTV 桌面客户端中使用此功能，或在服务端启动时通过环境变量 <code>CANVAS_LOCAL_MOUNT_ROOTS</code> 显式配置允许挂载的目录前缀。
                    </p>
                </div>
            </AppModal>

            <AppModal
                open={Boolean(renamingMount)}
                title="重命名挂载目录"
                okText="保存"
                cancelText="取消"
                confirmLoading={renameSaving}
                onCancel={() => {
                    if (!renameSaving) setRenamingMount(null);
                }}
                onOk={() => void handleConfirmRename()}
            >
                <Input
                    autoFocus
                    value={renameDraft}
                    maxLength={80}
                    placeholder="输入目录显示名称"
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onPressEnter={() => void handleConfirmRename()}
                />
            </AppModal>

            <AppModal
                open={Boolean(unmountingMount)}
                title="移除本地目录挂载"
                okText="移除挂载"
                cancelText="取消"
                confirmLoading={unmounting}
                okButtonProps={{ danger: true }}
                onCancel={() => {
                    if (!unmounting) setUnmountingMount(null);
                }}
                onOk={() => void handleConfirmUnmount()}
            >
                <p>
                    确定移除「{unmountingMount?.name}」的只读挂载吗？此操作仅清理 BeefTV 内部的索引与缩略图缓存，<strong>不会删除或修改原目录及 NAS 中的任何文件</strong>。
                </p>
            </AppModal>
        </>
    );
}
