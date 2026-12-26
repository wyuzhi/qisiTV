import { App, Button, Popover } from "antd";
import { CheckCircle2, CircleAlert, Monitor, LoaderCircle, Plug, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { disconnectBrowserAgent, getBrowserAgentConnection, subscribeBrowserAgentConnection } from "@/services/browser-agent-connection";
import { isBrowserWorkspace, isEngineWebsite } from "@/services/browser-workspace";
import { getProjectFolderState, subscribeProjectFolderState, type ProjectFolderState } from "@/services/browser-project-folder";
import { engineRequest, getEngineSession } from "@/services/engine-session";
import type { EngineFolderStatus } from "@/services/browser-engine-migration";

import { exportCanvasProjects, exportCanvasProjectsByIds } from "@/lib/canvas/canvas-export";
import { resolveWorkspaceExportCanvasIds } from "@/lib/canvas/canvas-workspace-project";
import { ApiError } from "@/services/api/request";
import { fetchExternalCanvasWrites, subscribeExternalCanvasEvent, undoExternalCanvasWrite, type ExternalCanvasWrite } from "@/services/canvas-external-writes";
import { refreshLocalCanvasProjectIfChanged, syncLocalCanvasProjectToBackend } from "@/services/local-workspace-repository";
import { loadCanvasProjectForEditing } from "@/services/local-workspace-sync";
import { highlightAssistantNodes } from "./canvas-assistant-highlight";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { canvasSyncProgressKey, useSyncProgressStore, type SyncProjectProgress } from "@/stores/use-sync-progress-store";
import { workspaceCapabilities } from "@/services/workspace-mode";

export type CanvasSyncStatusView = {
    label: string;
    detail: string;
    note?: string;
    tone: "saved" | "saving" | "failed";
    action?: "retry-save";
    diskFolder?: string;
};

/** 顶栏保存状态的文案与可用操作：只说这份画布现在是否已保存、失败时支持重试。 */
export function canvasSyncStatusView(progress: Pick<SyncProjectProgress, "phase" | "message"> | undefined): CanvasSyncStatusView {
    const phase = progress?.phase;
    if (phase === "error") return { label: "保存失败", tone: "failed", detail: "保存没有完成，修改仍保留在本机。", action: "retry-save" };
    if (phase === "pending" || phase === "saving" || phase === "uploading") return { label: "正在保存", tone: "saving", detail: "正在保存到本机。" };
    return { label: "已保存在本地", tone: "saved", detail: "画布已保存在本机。" };
}

function syncStatusIcon(tone: CanvasSyncStatusView["tone"]) {
    if (tone === "saving") return <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />;
    return tone === "failed" ? <CircleAlert className="size-3.5" /> : <CheckCircle2 className="size-3.5 text-emerald-500" />;
}

export function engineFolderSyncView(view: CanvasSyncStatusView, folder?: EngineFolderStatus, error?: string): CanvasSyncStatusView {
    if (view.tone === "failed" || view.tone === "saving") return view;
    if (error) return { label: "文件夹状态未确认", tone: "failed", detail: error, note: "请保持本机引擎运行，打开本机项目与引擎查看保存状态。" };
    if (folder?.state === "conflict" || folder?.state === "error") return { label: "项目文件夹未保存", tone: "failed", detail: folder.error || "文件夹写入未完成。", note: "引擎保留了修改，最后确认的项目文件不会被覆盖。" };
    if (!folder || folder.pending || folder.state !== "ready" || folder.revision !== folder.exportedRevision) return { label: "正在写入项目文件夹", tone: "saving", detail: "正在核对项目与素材是否完整写入本机文件夹。" };
    return { label: "已写入项目文件夹", tone: "saved", diskFolder: folder.directory, detail: folder.directory, note: "项目与素材已确认落盘。助手会话及完整工作区备份还需保留引擎数据目录。" };
}

export function browserFolderSyncView(view: CanvasSyncStatusView, progress: Pick<SyncProjectProgress, "phase" | "message" | "storageTarget"> | undefined, folder: ProjectFolderState, projectId: string): CanvasSyncStatusView {
    if (progress?.phase === "error" && progress.message) return { ...view, detail: progress.message };
    if (view.tone === "failed" || view.tone === "saving") return view;
    if (folder.ready && folder.projectDirectories[projectId] && progress?.phase === "done" && progress.storageTarget === "project-folder") {
        return { label: "已写入项目文件夹", tone: "saved", diskFolder: folder.projectDirectories[projectId], detail: `${folder.rootName}/${folder.projectDirectories[projectId]}`, note: "项目与素材已保存到你授权的本机文件夹。" };
    }
    if (progress?.phase === "done" && progress.storageTarget === "browser-cache") {
        return {
            label: "仅保存在此浏览器", tone: "saved", detail: "当前内容已暂存在此浏览器，尚未写入项目文件夹。",
            note: folder.supported
                ? "关闭隐私窗口或清理网站数据可能丢失草稿。请下载当前内容，或选择本机文件夹长期保存。"
                : "关闭隐私窗口或清理网站数据可能丢失草稿。请先点击「下载当前内容」，将画布和素材一起备份。",
        };
    }
    if (folder.status === "permission-required") return {
        label: "文件夹需重新授权", tone: "failed", detail: "项目文件夹的访问权限已失效。",
        note: "请重新授权原文件夹，再确认画布已保存。已有文件仍在本机，暂时不要清除网站数据。",
    };
    if (!folder.supported) return { label: "网页画布 · 暂存待确认", tone: "saving", detail: "尚未确认浏览器已保存本次内容。", note: "请等待保存完成，关闭窗口前可下载当前内容。" };
    return { label: "网页画布 · 文件夹保存待确认", tone: "saved", detail: "尚未确认本次内容已写入项目文件夹。", note: folder.ready ? "请等待保存完成；暂时不要清理网站数据。" : "基础画布可继续使用。需要长期保存时，选择本机项目文件夹。" };
}

export function CanvasSyncStatus({ projectId, onOpenVersions }: { projectId: string; onOpenVersions?: () => void }) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const progress = useSyncProgressStore((state) => state.syncingProjects[canvasSyncProgressKey(projectId)]);
    const localOnly = workspaceCapabilities().local;
    const [busy, setBusy] = useState(false);
    const [statusOpen, setStatusOpen] = useState(false);
    const engine = isEngineWebsite();
    const browser = isBrowserWorkspace();
    const agent = useSyncExternalStore(subscribeBrowserAgentConnection, getBrowserAgentConnection, getBrowserAgentConnection);
    const agentStatus = !browser ? "" : agent.status === "connected" ? "Agent 已连接"
        : agent.status === "reconnecting" ? "Agent 重连中" : agent.canResume ? "Agent 已断线" : "";
    const browserFolder = useSyncExternalStore(subscribeProjectFolderState, getProjectFolderState);
    const folder = useQuery({
        queryKey: ["engine-project-folder", getEngineSession()?.sessionId, projectId],
        queryFn: ({ signal }) => engineRequest<EngineFolderStatus>(`/engine/shell/project-folders/status?canvasId=${encodeURIComponent(projectId)}`, { signal }),
        enabled: engine && Boolean(projectId), retry: false, refetchInterval: engine ? 4000 : false,
    });
    const refetchFolder = folder.refetch;
    useEffect(() => { if (engine && projectId) void refetchFolder(); }, [engine, projectId, progress?.phase, refetchFolder]);
    const normalView = canvasSyncStatusView(progress);
    const view = engine ? engineFolderSyncView(normalView, folder.data, folder.error?.message) : browser ? browserFolderSyncView(normalView, progress, browserFolder, projectId) : normalView;
    const [externalWrites, setExternalWrites] = useState<ExternalCanvasWrite[]>([]);
    const [externalWriteOpen, setExternalWriteOpen] = useState(false);
    const [undoingOpId, setUndoingOpId] = useState<string | null>(null);
    const highlightedOpIdsRef = useRef<Set<string>>(new Set());
    const lastProjectIdRef = useRef<string>(projectId);

    useEffect(() => {
        if (lastProjectIdRef.current !== projectId) {
            lastProjectIdRef.current = projectId;
            setExternalWrites([]);
            setExternalWriteOpen(false);
        }
        if (!localOnly || browser || !projectId) {
            setExternalWrites([]);
            return;
        }
        let cancelled = false;
        const loadWrites = () => {
            void fetchExternalCanvasWrites(projectId)
                .then((items) => {
                    if (cancelled) return;
                    setExternalWrites(items);
                    const latest = items.find((item) => !item.undone);
                    if (latest && !highlightedOpIdsRef.current.has(latest.opId)) {
                        highlightedOpIdsRef.current.add(latest.opId);
                        if (latest.changedNodeIds?.length && typeof document !== "undefined") {
                            highlightAssistantNodes(document.body, latest.changedNodeIds);
                        }
                    }
                })
                .catch(() => {});
        };
        loadWrites();
        const unsubscribe = subscribeExternalCanvasEvent((changedCanvasId) => {
            if (changedCanvasId === projectId) loadWrites();
        });
        return () => {
            cancelled = true;
            unsubscribe();
        };
    }, [localOnly, browser, projectId]);

    const latestExternalWrite = externalWrites.find((item) => !item.undone);
    const handleUndoExternalWrite = async (write: ExternalCanvasWrite) => {
        setUndoingOpId(write.opId);
        let restoredNodeIds: string[] = write.changedNodeIds ?? [];
        try {
            try {
                const result = await undoExternalCanvasWrite(projectId, write.opId);
                if (result.restoredNodeIds?.length) {
                    restoredNodeIds = result.restoredNodeIds;
                }
            } catch (error) {
                if (!(error instanceof ApiError && error.reason === "already_undone")) {
                    throw error;
                }
            }
            setExternalWrites((current) =>
                current.map((item) => (item.opId === write.opId ? { ...item, undone: true } : item)),
            );
            setExternalWriteOpen(false);
            message.success(`已撤销 ${write.clientLabel} 的改动`);
            if (write.op === "canvas.create") {
                useCanvasStore.getState().deleteProjects([projectId]);
                if (typeof window !== "undefined") {
                    navigate("/canvas");
                }
                return;
            }
            void refreshLocalCanvasProjectIfChanged(projectId)
                .then(() => {
                    if (restoredNodeIds.length && typeof document !== "undefined") {
                        highlightAssistantNodes(document.body, restoredNodeIds);
                    }
                })
                .catch(() => {});
            void fetchExternalCanvasWrites(projectId)
                .then((refreshed) => setExternalWrites(refreshed))
                .catch(() => {});
        } catch (error) {
            message.error(error instanceof Error && error.message ? error.message : "撤销外部改动失败，请重试");
        } finally {
            setUndoingOpId(null);
        }
    };
    // Browser and engine users need the storage target even after a save.
    const showSaveStatus = browser || engine || !localOnly || view.tone === "failed";
    useEffect(() => { if (!showSaveStatus) setStatusOpen(false); }, [showSaveStatus]);
    const label = agentStatus ? `${view.label} · ${agentStatus}` : view.label;
    const tooltip = view.diskFolder ? `${label} · ${view.diskFolder}` : label;
    const run = async (operation: () => Promise<unknown>) => {
        setBusy(true);
        try {
            await operation();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "操作失败，请重试");
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            {latestExternalWrite ? (
                <Popover
                    trigger="click"
                    placement="bottom"
                    open={externalWriteOpen}
                    onOpenChange={setExternalWriteOpen}
                    content={
                        <div className="max-w-80 space-y-2.5" data-canvas-no-zoom>
                            <div className="space-y-1">
                                <p className="text-xs font-medium">
                                    外部改动来源：{latestExternalWrite.clientLabel}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                    {latestExternalWrite.summary}（v{latestExternalWrite.revisionBefore} → v{latestExternalWrite.revisionAfter}）
                                </p>
                                {latestExternalWrite.modifiedNodes?.length ? (
                                    <p className="text-xs text-muted-foreground">
                                        涉及节点：{latestExternalWrite.modifiedNodes.map((node) => node.title || node.id).join("、")}
                                    </p>
                                ) : null}
                            </div>
                            <div className="flex flex-wrap gap-2">
                                {latestExternalWrite.changedNodeIds?.length ? (
                                    <Button
                                        size="small"
                                        onClick={() => {
                                            if (typeof document !== "undefined") {
                                                highlightAssistantNodes(document.body, latestExternalWrite.changedNodeIds);
                                            }
                                        }}
                                    >
                                        定位改动节点
                                    </Button>
                                ) : null}
                                <Button
                                    size="small"
                                    danger
                                    icon={<Undo2 className="size-3.5" />}
                                    loading={undoingOpId === latestExternalWrite.opId}
                                    onClick={() => void handleUndoExternalWrite(latestExternalWrite)}
                                >
                                    撤销此次改动
                                </Button>
                            </div>
                        </div>
                    }
                >
                    <Button
                        size="small"
                        type="text"
                        data-canvas-external-write-op={latestExternalWrite.opId}
                        aria-label={`外部改动：${latestExternalWrite.clientLabel} ${latestExternalWrite.summary}`}
                        icon={<Undo2 className="size-3.5" />}
                    >
                        <span className="canvas-sync-status-label text-xs">
                            外部改动 · {latestExternalWrite.clientLabel}：{latestExternalWrite.summary}
                        </span>
                    </Button>
                </Popover>
            ) : null}
            {showSaveStatus ? <Popover
                trigger="click"
                placement="bottom"
                open={statusOpen}
                onOpenChange={setStatusOpen}
                content={
                    <div className="max-w-80 space-y-3" data-canvas-no-zoom>
                        <p role="status" className="text-sm">{view.detail}</p>
                        {view.note ? <p className="text-xs text-muted-foreground">{view.note}</p> : null}
                        {agentStatus ? <div className="space-y-2 border-y border-border py-2">
                            <p role="status" className="text-xs leading-5">{agent.message}</p>
                            {agent.activeCommands > 0 ? <p className="text-xs leading-5">正在执行指令。断开连接不会取消已提交的操作。</p> : null}
                            <div className="flex flex-wrap items-center gap-3">
                                <Button size="small" onClick={disconnectBrowserAgent}>断开连接</Button>
                                <Link to="/agents" className="text-xs underline underline-offset-2">管理 Agent</Link>
                            </div>
                        </div> : null}
                        <div className="flex flex-wrap gap-2">
                            {engine ? <Link to="/engine"><Button size="small">查看项目文件夹</Button></Link> : null}
                            {browser && browserFolder.supported ? <Link to="/local"><Button size="small">{browserFolder.status === "permission-required" ? "重新授权文件夹" : browserFolder.ready ? "查看项目文件夹" : "选择项目文件夹"}</Button></Link> : null}
                            {view.action === "retry-save" ? <Button size="small" type="primary" loading={busy} onClick={() => void run(() => syncLocalCanvasProjectToBackend(projectId))}>重试保存</Button> : null}
                            <Button
                                size="small"
                                disabled={busy}
                                onClick={() =>
                                    void run(async () => {
                                        const store = useCanvasStore.getState();
                                        const project = store.openProject(projectId);
                                        if (project) {
                                            let skippedCount = 0;
                                            const result = await exportCanvasProjects([project], `${project.title}-本地草稿`, {
                                                folders: store.folders,
                                                allowMissingMedia: true,
                                                onSkippedFiles: (missing) => { skippedCount = missing.length; },
                                            });
                                            if (result === "cancelled") return;
                                            if (skippedCount > 0) message.warning(`已导出备份，已自动跳过 ${skippedCount} 个缺失或无法读取的素材`);
                                        }
                                    })
                                }
                            >
                                下载当前内容
                            </Button>
                            <Button
                                size="small"
                                disabled={busy}
                                onClick={() =>
                                    void run(async () => {
                                        const store = useCanvasStore.getState();
                                        const ids = resolveWorkspaceExportCanvasIds(store.projects, [projectId]);
                                        await exportCanvasProjectsByIds(
                                            ids,
                                            async (id) => {
                                                const loaded = await loadCanvasProjectForEditing(id).catch(() => undefined);
                                                if (loaded) return loaded;
                                                const cached = store.openProject(id);
                                                return cached && !cached.summaryOnly ? cached : undefined;
                                            },
                                            {
                                                folders: store.folders,
                                                allowMissingMedia: true,
                                                onSkipped: (count) => message.warning(`已导出备份，已自动跳过 ${count} 个缺失或无法读取的素材`),
                                            },
                                        );
                                    })
                                }
                            >
                                导出整个项目
                            </Button>
                            {onOpenVersions ? (
                                <Button
                                    size="small"
                                    onClick={() => {
                                        setStatusOpen(false);
                                        onOpenVersions();
                                    }}
                                >
                                    版本记录{progress?.draftCount ? ` · ${progress.draftCount} 份草稿` : ""}
                                </Button>
                            ) : null}
                        </div>
                    </div>
                }
            >
                <Button
                    type="text"
                    size="small"
                    className={browser || engine ? "canvas-website-save-status" : undefined}
                    title={tooltip}
                    danger={view.tone === "failed"}
                    aria-label={`画布保存状态：${label}`}
                    icon={browser && view.tone === "saved" && !view.diskFolder ? <Monitor className="size-3.5" /> : syncStatusIcon(view.tone)}
                >
                    <span className="canvas-sync-status-label text-xs">{view.label}</span>
                    {agentStatus ? <span className="inline-flex shrink-0 items-center gap-1 text-xs">
                        <Plug className="size-3.5" aria-hidden />
                        <span className="hidden lg:inline">{agentStatus}</span>
                    </span> : null}
                </Button>
            </Popover> : null}
        </>
    );
}
