import { Alert, App, Button, Spin } from "antd";
import {
    Cloud,
    CloudDownload,
    CloudUpload,
    Folder,
    History,
    RefreshCw,
    RotateCcw,
    Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AppModal } from "@/components/ui/product/app-modal";
import { hydrateCanvasLibraryFolders } from "@/lib/canvas/canvas-folder-storage";
export { useCloudSyncAvailable } from "./use-cloud-sync-available";
import { useCloudSyncAccountKey } from "./use-cloud-sync-available";
import {
    invalidateCloudSyncCanvasesCache,
    publishCloudSyncCanvasesSnapshot,
} from "./use-cloud-sync-indicator";
import { CloudSyncListLoading, CloudSyncProgress } from "./CloudSyncProgress";
import { CloudSyncMembershipModal } from "./CloudSyncMembershipModal";
import { CloudSyncPreferencesStrip } from "./CloudSyncPreferencesStrip";
import { CloudSyncQuotaCard } from "./CloudSyncQuotaCard";
import { CloudSyncCanvasList, formatSyncTime, stateBadgeStyle } from "./CloudSyncCanvasList";
import { groupCloudSyncCanvases, type CloudSyncProjectGroup } from "./cloud-sync-project-groups";
import { ApiError } from "@/services/api/request";
import {
    cloudSyncStateMeta,
    deleteCloudSyncCanvas,
    formatCloudSyncBytes,
    getCloudSyncStatus,
    listCloudSyncCanvases,
    listCloudSyncRevisions,
    pullCloudSyncCanvas,
    purgeCloudSyncTrash,
    pushCloudSyncCanvas,
    restoreCloudSyncRevision,
    type CloudSyncCanvasItem,
    type CloudSyncRevisionSummary,
    type CloudSyncStatus,
} from "@/services/api/cloud-sync";
import {
    flushLocalCanvasBackendSaves,
    flushLocalWorkspace,
    hydrateLocalCanvasProjectsFromBackend,
    refreshLocalCanvasProjectIfChanged,
} from "@/services/local-workspace-repository";

// 用途：画布与工作区云同步弹窗（配额总览、上传/拉取、云端历史版本查看与恢复）。
// 消费 token 组：--user-surface / --user-surface-muted / --user-border / --user-ink / --user-ink-muted / --status-success / --status-warning / --r-md / --r-lg / --fs-caption / --fs-body。
// 接管对象：AppModal 统一弹窗壳；明暗主题全部由语义 CSS 变量自动适配。

type CloudSyncModalProps = {
    open: boolean;
    canvasId?: string;
    canvasTitle?: string;
    onClose: () => void;
    onCanvasUpdated?: (canvasId: string) => void;
};

const CLOUD_SYNC_SPACE_STORAGE_PREFIX = "beeftv:cloud-sync-space:";

function readStoredTeamId(accountKey: string): string {
    if (!accountKey || typeof window === "undefined") return "";
    try {
        return window.localStorage.getItem(`${CLOUD_SYNC_SPACE_STORAGE_PREFIX}${accountKey}`)?.trim() || "";
    } catch {
        return "";
    }
}

function writeStoredTeamId(accountKey: string, teamId: string): void {
    if (!accountKey || typeof window === "undefined") return;
    try {
        const key = `${CLOUD_SYNC_SPACE_STORAGE_PREFIX}${accountKey}`;
        if (teamId) {
            window.localStorage.setItem(key, teamId);
        } else {
            window.localStorage.removeItem(key);
        }
    } catch {
        // Ignore storage quota / private mode errors.
    }
}

export function CloudSyncModal({
    open,
    canvasId,
    canvasTitle,
    onClose,
    onCanvasUpdated,
}: CloudSyncModalProps) {
    const { message } = App.useApp();
    const accountKey = useCloudSyncAccountKey();
    const [selectedTeamId, setSelectedTeamId] = useState<string>(() => readStoredTeamId(accountKey));
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [status, setStatus] = useState<CloudSyncStatus | null>(null);
    const [canvases, setCanvases] = useState<CloudSyncCanvasItem[]>([]);
    const [busyKey, setBusyKey] = useState<string | null>(null);

    const [activeRevisionCanvasId, setActiveRevisionCanvasId] = useState<string | null>(canvasId ?? null);
    const [revisions, setRevisions] = useState<CloudSyncRevisionSummary[]>([]);
    const [revisionsLoading, setRevisionsLoading] = useState(false);
    const [revisionsError, setRevisionsError] = useState("");
    const [confirmRestoreRev, setConfirmRestoreRev] = useState<number | null>(null);
    const [confirmDeleteCanvasId, setConfirmDeleteCanvasId] = useState<string | null>(null);
    const [confirmPurgeTrash, setConfirmPurgeTrash] = useState(false);
    const [membershipModalOpen, setMembershipModalOpen] = useState(false);
    const [prefsRefreshKey, setPrefsRefreshKey] = useState(0);

    const mountedRef = useRef(true);
    const openRef = useRef(open);
    const selectedTeamIdRef = useRef(selectedTeamId);
    const busyRef = useRef(false);
    const refreshAbortRef = useRef<AbortController | null>(null);
    const opAbortRef = useRef<AbortController | null>(null);
    const loadSeqRef = useRef(0);
    const revisionSeqRef = useRef(0);

    useEffect(() => {
        selectedTeamIdRef.current = selectedTeamId;
    }, [selectedTeamId]);

    useEffect(() => {
        const saved = readStoredTeamId(accountKey);
        selectedTeamIdRef.current = saved;
        setSelectedTeamId(saved);
    }, [accountKey]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            refreshAbortRef.current?.abort();
            refreshAbortRef.current = null;
            opAbortRef.current?.abort();
            opAbortRef.current = null;
        };
    }, []);

    useEffect(() => {
        openRef.current = open;
        if (!open) {
            setMembershipModalOpen(false);
            refreshAbortRef.current?.abort();
            refreshAbortRef.current = null;
        }
    }, [open]);

    const isSpaceAccessMissingError = (err: unknown): boolean => {
        if (!(err instanceof ApiError)) return false;
        const code = err.status ?? err.code;
        return code === 403 || code === 404;
    };

    const refreshAll = useCallback(async (overrideTeamId?: string) => {
        refreshAbortRef.current?.abort();
        const controller = new AbortController();
        refreshAbortRef.current = controller;
        const seq = ++loadSeqRef.current;
        const targetTeamId = overrideTeamId !== undefined ? overrideTeamId : selectedTeamIdRef.current;
        setLoading(true);
        setLoadError("");
        try {
            let activeTeamId = targetTeamId;
            let st: CloudSyncStatus;
            try {
                st = await getCloudSyncStatus(controller.signal, activeTeamId || undefined);
            } catch (err) {
                if (controller.signal.aborted || !mountedRef.current || !openRef.current || seq !== loadSeqRef.current) {
                    return;
                }
                if (activeTeamId && isSpaceAccessMissingError(err)) {
                    activeTeamId = "";
                    selectedTeamIdRef.current = "";
                    setSelectedTeamId("");
                    writeStoredTeamId(accountKey, "");
                    st = await getCloudSyncStatus(controller.signal);
                } else {
                    throw err;
                }
            }
            if (controller.signal.aborted || !mountedRef.current || !openRef.current || seq !== loadSeqRef.current) return;
            if (
                activeTeamId
                && st.connected
                && st.enabled
                && Array.isArray(st.spaces)
                && !st.spaces.some((s) => (s.team_id || "") === activeTeamId)
            ) {
                activeTeamId = "";
                selectedTeamIdRef.current = "";
                setSelectedTeamId("");
                writeStoredTeamId(accountKey, "");
                st = await getCloudSyncStatus(controller.signal);
                if (controller.signal.aborted || !mountedRef.current || !openRef.current || seq !== loadSeqRef.current) return;
            }
            setStatus(st);
            if ((st.trash_canvas_count ?? 0) === 0) {
                setConfirmPurgeTrash(false);
            }
            if (!st.connected || !st.enabled) {
                setCanvases([]);
                return;
            }
            const list = await listCloudSyncCanvases(controller.signal, activeTeamId || undefined);
            if (controller.signal.aborted || !mountedRef.current || !openRef.current || seq !== loadSeqRef.current) return;
            setCanvases(list);
            if (!activeTeamId) {
                publishCloudSyncCanvasesSnapshot(list, accountKey);
            }
        } catch (error) {
            if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
            if (!mountedRef.current || !openRef.current || seq !== loadSeqRef.current) return;
            setLoadError(error instanceof Error ? error.message : "读取云同步状态失败，请重试");
        } finally {
            if (refreshAbortRef.current === controller) {
                refreshAbortRef.current = null;
            }
            if (mountedRef.current && seq === loadSeqRef.current) {
                setLoading(false);
            }
        }
    }, [accountKey]);

    const loadRevisions = useCallback(async (targetId: string, signal?: AbortSignal, teamId?: string) => {
        const seq = ++revisionSeqRef.current;
        setRevisionsLoading(true);
        setRevisionsError("");
        setConfirmRestoreRev(null);
        try {
            const items = await listCloudSyncRevisions(targetId, 20, signal, teamId || undefined);
            if (!mountedRef.current || !openRef.current || seq !== revisionSeqRef.current) return;
            setRevisions(items);
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") return;
            if (!mountedRef.current || !openRef.current || seq !== revisionSeqRef.current) return;
            setRevisions([]);
            setRevisionsError(error instanceof Error ? error.message : "读取云端历史版本失败");
        } finally {
            if (mountedRef.current && seq === revisionSeqRef.current) {
                setRevisionsLoading(false);
            }
        }
    }, []);

    const handleSelectTeamId = useCallback((nextTeamId: string) => {
        if (busyRef.current) return;
        selectedTeamIdRef.current = nextTeamId;
        setSelectedTeamId(nextTeamId);
        writeStoredTeamId(accountKey, nextTeamId);
        setCanvases([]);
        setActiveRevisionCanvasId(canvasId ?? null);
        setConfirmRestoreRev(null);
        setConfirmDeleteCanvasId(null);
        setConfirmPurgeTrash(false);
        setRevisions([]);
        setRevisionsError("");
        setLoadError("");
        void refreshAll(nextTeamId);
    }, [accountKey, canvasId, refreshAll]);

    useEffect(() => {
        if (!open) return;
        setActiveRevisionCanvasId(canvasId ?? null);
        setConfirmRestoreRev(null);
        setConfirmDeleteCanvasId(null);
        setConfirmPurgeTrash(false);
        setRevisions([]);
        setRevisionsError("");
        void refreshAll();
        return () => {
            refreshAbortRef.current?.abort();
            refreshAbortRef.current = null;
        };
    }, [open, canvasId, refreshAll]);

    const currentCanvas = useMemo(
        () => (canvasId ? canvases.find((item) => item.canvasId === canvasId) ?? null : null),
        [canvasId, canvases],
    );

    const spaceReady = Boolean(
        status
        && (!status.connected || !status.enabled || (status.team_id || "") === selectedTeamId),
    );
    const syncReady = Boolean(spaceReady && status?.connected && status?.enabled);

    useEffect(() => {
        if (!open || !syncReady || !activeRevisionCanvasId) {
            setRevisions([]);
            setRevisionsError("");
            return;
        }
        const matched = canvases.find((item) => item.canvasId === activeRevisionCanvasId);
        if (!matched?.cloudExists) {
            setRevisions([]);
            setRevisionsError("");
            return;
        }
        const controller = new AbortController();
        void loadRevisions(activeRevisionCanvasId, controller.signal, selectedTeamId);
        return () => controller.abort();
    }, [open, syncReady, activeRevisionCanvasId, canvases, selectedTeamId, loadRevisions]);

    const flushPendingLocalEdits = useCallback(async () => {
        await flushLocalWorkspace();
        await flushLocalCanvasBackendSaves();
    }, []);

    const syncLocalCanvasesView = useCallback(
        async (targetCanvasIds: string[]) => {
            await Promise.all([
                hydrateCanvasLibraryFolders().catch(() => {}),
                hydrateLocalCanvasProjectsFromBackend().catch(() => {}),
            ]);
            if (canvasId && targetCanvasIds.includes(canvasId)) {
                await refreshLocalCanvasProjectIfChanged(canvasId).catch(() => {});
                onCanvasUpdated?.(canvasId);
            }
        },
        [canvasId, onCanvasUpdated],
    );

    const syncLocalCanvasView = useCallback(
        async (targetCanvasId: string) => {
            await syncLocalCanvasesView([targetCanvasId]);
        },
        [syncLocalCanvasesView],
    );

    const handleCancelTransfer = useCallback(() => {
        opAbortRef.current?.abort();
    }, []);

    const refreshOrInvalidateIndicator = useCallback(async () => {
        if (mountedRef.current && openRef.current) {
            await refreshAll();
        } else {
            invalidateCloudSyncCanvasesCache();
        }
    }, [refreshAll]);

    const handlePush = async (targetId: string) => {
        if (busyRef.current) return;
        busyRef.current = true;
        const controller = new AbortController();
        opAbortRef.current = controller;
        setBusyKey(`push:${targetId}`);
        try {
            await flushPendingLocalEdits();
            const res = await pushCloudSyncCanvas(targetId, {
                autoResolve: true,
                teamId: selectedTeamIdRef.current || undefined,
                signal: controller.signal,
            });
            if (!mountedRef.current) return;
            if (res.conflictCount > 0) {
                message.warning(
                    `已自动合并并上传至云端 v${res.cloudRevision}，其中 ${res.conflictCount} 个冲突副本已折叠保留在画布上`,
                );
                await syncLocalCanvasView(targetId);
            } else if (res.merged) {
                message.success(`已合并云端改动并上传至 v${res.cloudRevision}`);
                await syncLocalCanvasView(targetId);
            } else {
                const mediaNote = res.uploadedBlobs > 0 ? `，上传 ${res.uploadedBlobs} 个素材` : "";
                const sessionNote = (res.syncedSessions ?? 0) > 0 ? `，同步 ${res.syncedSessions} 段助手会话` : "";
                message.success(`已上传到云端 v${res.cloudRevision}${mediaNote}${sessionNote}`);
            }
            if (res.sessionSyncWarning) {
                message.info(res.sessionSyncWarning);
            }
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") {
                if (mountedRef.current) message.info("已取消本次同步");
                await refreshOrInvalidateIndicator();
                return;
            }
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "上传到云端失败，请重试");
            }
        } finally {
            if (opAbortRef.current === controller) opAbortRef.current = null;
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const handlePull = async (targetId: string) => {
        if (busyRef.current) return;
        busyRef.current = true;
        const controller = new AbortController();
        opAbortRef.current = controller;
        setBusyKey(`pull:${targetId}`);
        try {
            await flushPendingLocalEdits();
            const res = await pullCloudSyncCanvas(targetId, {
                teamId: selectedTeamIdRef.current || undefined,
                signal: controller.signal,
            });
            await syncLocalCanvasView(targetId);
            if (!mountedRef.current) return;
            if (res.conflictCount > 0) {
                message.warning(
                    `已拉取云端 v${res.cloudRevision} 并自动合并，${res.conflictCount} 个本地冲突副本已折叠保留`,
                );
            } else {
                const mediaNote = res.downloadedBlobs > 0 ? `，同步 ${res.downloadedBlobs} 个素材` : "";
                const sessionNote = (res.syncedSessions ?? 0) > 0 ? `，恢复 ${res.syncedSessions} 段助手会话` : "";
                message.success(`已从云端拉取 v${res.cloudRevision}${mediaNote}${sessionNote}`);
            }
            if (res.sessionSyncWarning) {
                message.info(res.sessionSyncWarning);
            }
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") {
                if (mountedRef.current) message.info("已取消本次同步");
                await refreshOrInvalidateIndicator();
                return;
            }
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "从云端拉取失败，请重试");
            }
        } finally {
            if (opAbortRef.current === controller) opAbortRef.current = null;
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const handleRestore = async (targetId: string, rev: number) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusyKey(`restore:${targetId}:${rev}`);
        try {
            await flushPendingLocalEdits();
            const res = await restoreCloudSyncRevision(targetId, rev, selectedTeamIdRef.current || undefined);
            await syncLocalCanvasView(targetId);
            if (!mountedRef.current) return;
            setConfirmRestoreRev(null);
            message.success(`已恢复历史版本 v${rev} 并同步至云端 v${res.cloudRevision}`);
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "恢复云端版本失败，请重试");
            }
        } finally {
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const handleDeleteCloud = async (targetId: string) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusyKey(`delete:${targetId}`);
        try {
            await deleteCloudSyncCanvas(targetId, selectedTeamIdRef.current || undefined);
            if (!mountedRef.current) return;
            setConfirmDeleteCanvasId(null);
            message.success("已移除云端副本（本地画布不受影响）");
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "移除云端副本失败，请重试");
            }
        } finally {
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const handlePurgeTrash = async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusyKey("purge-trash");
        try {
            const res = await purgeCloudSyncTrash(undefined, selectedTeamIdRef.current || undefined);
            if (!mountedRef.current) return;
            setConfirmPurgeTrash(false);
            if (res.freed_bytes > 0) {
                message.success(
                    `已清理回收站（移除 ${res.purged_canvases} 个画布，释放 ${formatCloudSyncBytes(res.freed_bytes)}）`,
                );
            } else if (res.purged_canvases > 0) {
                message.success(`已清理回收站中的 ${res.purged_canvases} 个画布`);
            } else {
                message.success("回收站已清空");
            }
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "清理回收站失败，请重试");
            }
        } finally {
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const handlePushProject = async (group: CloudSyncProjectGroup) => {
        if (group.pushableCanvasIds.length === 0 || busyRef.current) return;
        busyRef.current = true;
        const controller = new AbortController();
        opAbortRef.current = controller;
        setBusyKey(`push-project:${group.folderId}`);
        try {
            await flushPendingLocalEdits();
            let succeeded = 0;
            let failed = 0;
            let aborted = false;
            let firstError = "";
            let uploadedBlobs = 0;
            let conflictCount = 0;
            const updatedIds: string[] = [];

            for (const targetId of group.pushableCanvasIds) {
                if (!mountedRef.current || controller.signal.aborted) {
                    aborted = controller.signal.aborted;
                    break;
                }
                try {
                    const res = await pushCloudSyncCanvas(targetId, {
                        autoResolve: true,
                        teamId: selectedTeamIdRef.current || undefined,
                        signal: controller.signal,
                    });
                    succeeded += 1;
                    uploadedBlobs += res.uploadedBlobs;
                    conflictCount += res.conflictCount;
                    if (res.merged || res.conflictCount > 0) {
                        updatedIds.push(targetId);
                    }
                } catch (error) {
                    if (error instanceof DOMException && error.name === "AbortError") {
                        aborted = true;
                        break;
                    }
                    failed += 1;
                    if (!firstError) {
                        firstError = error instanceof Error ? error.message : "上传失败";
                    }
                }
            }

            if (updatedIds.length > 0) {
                await syncLocalCanvasesView(updatedIds);
            }
            if (!mountedRef.current) return;
            if (aborted) {
                message.info(succeeded > 0 ? `已取消剩余同步（已完成 ${succeeded} 个画布）` : "已取消本次同步");
            } else if (failed > 0 && succeeded === 0) {
                message.error(`项目「${group.folderName}」上传失败：${firstError}`);
            } else if (failed > 0) {
                message.warning(`项目「${group.folderName}」已上传 ${succeeded} 个画布，${failed} 个失败（${firstError}）`);
            } else if (conflictCount > 0) {
                message.warning(`项目「${group.folderName}」已上传 ${succeeded} 个画布，其中 ${conflictCount} 个冲突副本已折叠保留`);
            } else {
                const mediaNote = uploadedBlobs > 0 ? `，上传 ${uploadedBlobs} 个素材` : "";
                message.success(`项目「${group.folderName}」已上传 ${succeeded} 个画布${mediaNote}`);
            }
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "上传项目到云端失败，请重试");
            }
        } finally {
            if (opAbortRef.current === controller) opAbortRef.current = null;
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const handlePullProject = async (group: CloudSyncProjectGroup) => {
        if (group.pullableCanvasIds.length === 0 || busyRef.current) return;
        busyRef.current = true;
        const controller = new AbortController();
        opAbortRef.current = controller;
        setBusyKey(`pull-project:${group.folderId}`);
        try {
            await flushPendingLocalEdits();
            let succeeded = 0;
            let failed = 0;
            let aborted = false;
            let firstError = "";
            let downloadedBlobs = 0;
            let conflictCount = 0;
            const pulledIds: string[] = [];

            for (const targetId of group.pullableCanvasIds) {
                if (!mountedRef.current || controller.signal.aborted) {
                    aborted = controller.signal.aborted;
                    break;
                }
                try {
                    const res = await pullCloudSyncCanvas(targetId, {
                        teamId: selectedTeamIdRef.current || undefined,
                        signal: controller.signal,
                    });
                    succeeded += 1;
                    downloadedBlobs += res.downloadedBlobs;
                    conflictCount += res.conflictCount;
                    pulledIds.push(targetId);
                } catch (error) {
                    if (error instanceof DOMException && error.name === "AbortError") {
                        aborted = true;
                        break;
                    }
                    failed += 1;
                    if (!firstError) {
                        firstError = error instanceof Error ? error.message : "拉取失败";
                    }
                }
            }

            if (pulledIds.length > 0) {
                await syncLocalCanvasesView(pulledIds);
            }
            if (!mountedRef.current) return;
            if (aborted) {
                message.info(succeeded > 0 ? `已取消剩余同步（已完成 ${succeeded} 个画布）` : "已取消本次同步");
            } else if (failed > 0 && succeeded === 0) {
                message.error(`项目「${group.folderName}」拉取失败：${firstError}`);
            } else if (failed > 0) {
                message.warning(`项目「${group.folderName}」已拉取 ${succeeded} 个画布，${failed} 个失败（${firstError}）`);
            } else if (conflictCount > 0) {
                message.warning(`项目「${group.folderName}」已拉取 ${succeeded} 个画布，${conflictCount} 个本地冲突副本已折叠保留`);
            } else {
                const mediaNote = downloadedBlobs > 0 ? `，同步 ${downloadedBlobs} 个素材` : "";
                message.success(`项目「${group.folderName}」已拉取 ${succeeded} 个画布${mediaNote}`);
            }
            await refreshOrInvalidateIndicator();
        } catch (error) {
            if (mountedRef.current) {
                message.error(error instanceof Error ? error.message : "从云端拉取项目失败，请重试");
            }
        } finally {
            if (opAbortRef.current === controller) opAbortRef.current = null;
            busyRef.current = false;
            if (mountedRef.current) setBusyKey(null);
        }
    };

    const activeRevisionTarget = useMemo(
        () => (activeRevisionCanvasId ? canvases.find((c) => c.canvasId === activeRevisionCanvasId) ?? null : null),
        [activeRevisionCanvasId, canvases],
    );
    const { projectGroups, ungrouped } = useMemo(() => {
        const grouped = groupCloudSyncCanvases(canvases);
        return {
            projectGroups: grouped.projectGroups,
            ungrouped: canvasId
                ? grouped.ungrouped.filter((item) => item.canvasId !== canvasId)
                : grouped.ungrouped,
        };
    }, [canvases, canvasId]);
    const hasListContent = projectGroups.length > 0 || ungrouped.length > 0;
    const canWrite = status?.can_write !== false;
    const currentConfirmingDelete = Boolean(canvasId && confirmDeleteCanvasId === canvasId);
    const currentDeleting = Boolean(canvasId && busyKey === `delete:${canvasId}`);
    const canCancelTransfer = Boolean(
        busyKey
        && (busyKey.startsWith("push:")
            || busyKey.startsWith("pull:")
            || busyKey.startsWith("push-project:")
            || busyKey.startsWith("pull-project:")),
    );

    return (
        <AppModal
            open={open}
            onCancel={onClose}
            footer={null}
            width={680}
            scrollBody
            title={(
                <div className="flex items-center justify-between gap-3 pr-6">
                    <span className="inline-flex items-center gap-2 text-base font-semibold" style={{ color: "var(--user-ink)" }}>
                        <Cloud className="size-4" aria-hidden="true" />
                        <span>云同步</span>
                    </span>
                    <Button
                        size="small"
                        type="text"
                        icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
                        loading={loading}
                        onClick={() => {
                            setPrefsRefreshKey((n) => n + 1);
                            void refreshAll();
                        }}
                    >
                        刷新
                    </Button>
                </div>
            )}
        >
            <div className="flex flex-col gap-4 py-1" data-canvas-keyboard-scope>
                {loadError ? (
                    <Alert
                        type="error"
                        showIcon
                        title={loadError}
                        action={<Button size="small" onClick={() => void refreshAll()}>重试</Button>}
                    />
                ) : null}

                <CloudSyncQuotaCard
                    loading={loading}
                    spaceReady={spaceReady}
                    status={status}
                    selectedTeamId={selectedTeamId}
                    onSelectTeamId={handleSelectTeamId}
                    busyKey={busyKey}
                    confirmPurgeTrash={confirmPurgeTrash}
                    onRequestPurgeTrash={() => setConfirmPurgeTrash(true)}
                    onCancelPurgeTrash={() => setConfirmPurgeTrash(false)}
                    onConfirmPurgeTrash={() => void handlePurgeTrash()}
                    onOpenMembership={() => setMembershipModalOpen(true)}
                />

                <CloudSyncPreferencesStrip visible={syncReady} disabled={Boolean(busyKey)} refreshKey={prefsRefreshKey} />

                {/* Focused current canvas controls */}
                {canvasId && syncReady ? (
                    <section
                        className="rounded-lg border p-3.5"
                        style={{
                            background: "var(--user-surface)",
                            borderColor: "var(--user-border)",
                        }}
                    >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="truncate text-sm font-medium" style={{ color: "var(--user-ink)" }}>
                                        {currentCanvas?.title || canvasTitle || "当前画布"}
                                    </span>
                                    {currentCanvas?.folderId ? (
                                        <span
                                            className="inline-flex max-w-[200px] items-center gap-1 rounded px-2 py-0.5 text-xs font-medium"
                                            style={{
                                                color: "var(--user-ink-muted)",
                                                background: "var(--user-surface-muted)",
                                                border: "1px solid var(--user-border)",
                                            }}
                                            title={`项目：${currentCanvas.folderName?.trim() || "未命名项目"}`}
                                        >
                                            <Folder className="size-3 shrink-0" aria-hidden="true" />
                                            <span className="truncate">项目：{currentCanvas.folderName?.trim() || "未命名项目"}</span>
                                        </span>
                                    ) : null}
                                    {currentCanvas ? (() => {
                                        const badge = cloudSyncStateMeta(currentCanvas.syncState);
                                        return (
                                            <span
                                                className="inline-flex items-center rounded px-2 py-0.5 text-xs font-medium"
                                                style={stateBadgeStyle(badge.tone)}
                                            >
                                                {badge.label}
                                            </span>
                                        );
                                    })() : null}
                                    {currentCanvas?.syncedElsewhere && currentCanvas.syncState === "local_only" ? (
                                        <span
                                            className="inline-flex items-center rounded px-1.5 py-0.5 text-xs"
                                            style={stateBadgeStyle("neutral")}
                                        >
                                            已在其他空间同步
                                        </span>
                                    ) : null}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                                    {currentCanvas?.localRevision ? <span>本地 v{currentCanvas.localRevision}</span> : null}
                                    <span>云端 {currentCanvas?.cloudExists ? `v${currentCanvas.cloudRevision}` : "未上传"}</span>
                                    {currentCanvas?.lastSyncedAt ? <span>上次同步 {formatSyncTime(currentCanvas.lastSyncedAt)}</span> : null}
                                    {currentCanvas?.lastDeviceName ? <span>最近设备 {currentCanvas.lastDeviceName}</span> : null}
                                </div>
                                {currentCanvas?.lastError ? (
                                    <p className="mt-1.5 text-xs" role="alert" style={{ color: "var(--status-warning)" }}>
                                        上次同步异常：{currentCanvas.lastError}
                                    </p>
                                ) : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                <Button
                                    type="primary"
                                    size="small"
                                    icon={<CloudUpload className="size-3.5" aria-hidden="true" />}
                                    disabled={!canWrite || Boolean(busyKey)}
                                    loading={busyKey === `push:${canvasId}`}
                                    onClick={() => void handlePush(canvasId)}
                                >
                                    上传到云端
                                </Button>
                                <Button
                                    size="small"
                                    icon={<CloudDownload className="size-3.5" aria-hidden="true" />}
                                    disabled={!currentCanvas?.cloudExists || Boolean(busyKey)}
                                    loading={busyKey === `pull:${canvasId}`}
                                    onClick={() => void handlePull(canvasId)}
                                >
                                    从云端拉取
                                </Button>
                                {currentCanvas?.cloudExists ? (
                                    currentConfirmingDelete ? (
                                        <>
                                            <Button
                                                size="small"
                                                danger
                                                loading={currentDeleting}
                                                disabled={Boolean(busyKey) && !currentDeleting}
                                                onClick={() => void handleDeleteCloud(canvasId)}
                                            >
                                                确认移除云端
                                            </Button>
                                            <Button size="small" disabled={currentDeleting} onClick={() => setConfirmDeleteCanvasId(null)}>
                                                取消
                                            </Button>
                                        </>
                                    ) : (
                                        <Button
                                            size="small"
                                            type="text"
                                            icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                                            aria-label="移除当前画布的云端副本"
                                            disabled={!canWrite || Boolean(busyKey)}
                                            onClick={() => setConfirmDeleteCanvasId(canvasId)}
                                        />
                                    )
                                ) : null}
                            </div>
                        </div>
                    </section>
                ) : null}

                {/* Cloud revision history panel */}
                {syncReady && activeRevisionCanvasId && activeRevisionTarget?.cloudExists ? (
                    <section
                        className="rounded-lg border p-3.5"
                        style={{
                            background: "var(--user-surface)",
                            borderColor: "var(--user-border)",
                        }}
                    >
                        <div className="mb-2.5 flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 text-sm font-medium" style={{ color: "var(--user-ink)" }}>
                                <History className="size-4" aria-hidden="true" />
                                <span>云端历史版本{!canvasId ? ` · ${activeRevisionTarget.title}` : ""}</span>
                            </span>
                            {!canvasId ? (
                                <Button size="small" type="text" onClick={() => setActiveRevisionCanvasId(null)}>
                                    收起
                                </Button>
                            ) : null}
                        </div>

                        {revisionsError ? (
                            <p className="text-xs" role="alert" style={{ color: "var(--status-warning)" }}>{revisionsError}</p>
                        ) : revisionsLoading ? (
                            <div className="flex items-center gap-2 py-2 text-xs" style={{ color: "var(--user-ink-muted)" }}>
                                <Spin size="small" />
                                <span>正在加载历史版本…</span>
                            </div>
                        ) : revisions.length === 0 ? (
                            <p className="py-2 text-xs" style={{ color: "var(--user-ink-muted)" }}>暂无历史版本记录。</p>
                        ) : (
                            <div className="flex flex-col divide-y" style={{ borderColor: "var(--user-border)" }}>
                                {revisions.map((rev) => {
                                    const confirming = confirmRestoreRev === rev.cloud_revision;
                                    const restoring = busyKey === `restore:${activeRevisionCanvasId}:${rev.cloud_revision}`;
                                    const isLatest = Boolean(
                                        activeRevisionTarget?.cloudExists &&
                                        rev.cloud_revision === activeRevisionTarget.cloudRevision,
                                    );
                                    return (
                                        <div key={rev.cloud_revision} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2 text-xs">
                                                    <span className="font-medium tabular-nums" style={{ color: "var(--user-ink)" }}>
                                                        v{rev.cloud_revision}
                                                    </span>
                                                    <span style={{ color: "var(--user-ink-muted)" }}>
                                                        {rev.actor_name || "当前账号"}{rev.device_name ? ` · ${rev.device_name}` : ""}
                                                    </span>
                                                    <span className="tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                                                        {formatSyncTime(rev.created_at)}
                                                    </span>
                                                </div>
                                                {rev.summary ? (
                                                    <p className="mt-0.5 truncate text-xs" style={{ color: "var(--user-ink-muted)" }} title={rev.summary}>
                                                        {rev.summary}
                                                    </p>
                                                ) : null}
                                            </div>
                                            <div className="flex items-center gap-1.5">
                                                {isLatest ? (
                                                    <span
                                                        className="inline-flex items-center rounded px-2 py-0.5 text-xs font-medium"
                                                        style={stateBadgeStyle("neutral")}
                                                    >
                                                        当前版本
                                                    </span>
                                                ) : confirming ? (
                                                    <>
                                                        <Button
                                                            size="small"
                                                            type="primary"
                                                            loading={restoring}
                                                            disabled={Boolean(busyKey) && !restoring}
                                                            onClick={() => void handleRestore(activeRevisionCanvasId, rev.cloud_revision)}
                                                        >
                                                            确认恢复
                                                        </Button>
                                                        <Button
                                                            size="small"
                                                            disabled={restoring}
                                                            onClick={() => setConfirmRestoreRev(null)}
                                                        >
                                                            取消
                                                        </Button>
                                                    </>
                                                ) : (
                                                    <Button
                                                        size="small"
                                                        icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
                                                        disabled={!canWrite || Boolean(busyKey)}
                                                        onClick={() => setConfirmRestoreRev(rev.cloud_revision)}
                                                    >
                                                        恢复此版本
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                ) : null}

                <CloudSyncProgress busy={Boolean(busyKey)} onCancel={canCancelTransfer ? handleCancelTransfer : undefined} />

                {/* All / other canvases grouped by project */}
                {syncReady && loading && canvases.length === 0 ? (
                    <CloudSyncListLoading />
                ) : syncReady && (hasListContent || !canvasId) ? (
                    <section className="flex flex-col gap-2">
                        <CloudSyncCanvasList
                            projectGroups={projectGroups}
                            ungrouped={ungrouped}
                            currentCanvasId={canvasId}
                            canWrite={canWrite}
                            busyKey={busyKey}
                            activeRevisionCanvasId={activeRevisionCanvasId}
                            confirmDeleteCanvasId={confirmDeleteCanvasId}
                            onPushCanvas={(id) => void handlePush(id)}
                            onPullCanvas={(id) => void handlePull(id)}
                            onPushProject={(group) => void handlePushProject(group)}
                            onPullProject={(group) => void handlePullProject(group)}
                            onToggleRevisions={(id) =>
                                setActiveRevisionCanvasId((prev) => (prev === id ? null : id))
                            }
                            onRequestDeleteCanvas={(id) => setConfirmDeleteCanvasId(id)}
                            onCancelDeleteCanvas={() => setConfirmDeleteCanvasId(null)}
                            onConfirmDeleteCanvas={(id) => void handleDeleteCloud(id)}
                        />
                    </section>
                ) : null}
            </div>
            <CloudSyncMembershipModal
                open={membershipModalOpen}
                initialTeamId={selectedTeamId}
                onClose={() => setMembershipModalOpen(false)}
                onSettled={(targetTeamId) => {
                    message.success("云同步会员已生效，空间配额已同步更新");
                    if (targetTeamId !== undefined && targetTeamId !== selectedTeamIdRef.current) {
                        handleSelectTeamId(targetTeamId);
                        return;
                    }
                    void refreshAll();
                }}
            />
        </AppModal>
    );
}
