import { useCallback, useEffect, useRef, useState } from "react";
import { App } from "antd";

import { exportTimelineFcpxmlPackage } from "@/lib/timeline/timeline-fcpxml";
import { downloadOwnedOrBrowserMedia, saveOwnedOrBrowserVideoBlob } from "@/services/desktop-media-save";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineProject } from "@/types/timeline";

import { executeTimelineRender, type TimelineRenderOutcome } from "./canvas-timeline-export";

export type AssembledResourceNodeInput = {
    resourceId: string;
    title: string;
    durationMs?: number;
    width?: number;
    height?: number;
    size?: number;
    mimeType?: string;
};

type UseTimelineExportActionsOptions = {
    open: boolean;
    projectId?: string;
    draft: TimelineProject;
    nodes: CanvasNodeData[];
    defaultBaseTitle: string;
    onFeedback: (text: string) => void;
    message: { success: (text: string) => void; error: (text: string) => void };
    onCreateAssembledNode: (blob: Blob, title: string) => Promise<CanvasNodeData | null>;
    onCreateAssembledNodeFromResource?: (input: AssembledResourceNodeInput) => Promise<CanvasNodeData | null>;
};

export function useTimelineExportActions({
    open,
    projectId,
    draft,
    nodes,
    defaultBaseTitle,
    onFeedback,
    message,
    onCreateAssembledNode,
    onCreateAssembledNodeFromResource,
}: UseTimelineExportActionsOptions) {
    const { modal } = App.useApp();
    const [exporting, setExporting] = useState(false);
    const [finalizingExport, setFinalizingExport] = useState(false);
    const [exportPercent, setExportPercent] = useState(0);
    const [exportDetail, setExportDetail] = useState("");
    const finalizingExportRef = useRef(false);
    const exportControllerRef = useRef<AbortController | null>(null);

    useEffect(() => {
        if (!open) exportControllerRef.current?.abort();
        return () => exportControllerRef.current?.abort();
    }, [open]);

    const finishExport = useCallback(() => {
        exportControllerRef.current = null;
        finalizingExportRef.current = false;
        setExporting(false);
        setFinalizingExport(false);
        setExportPercent(0);
        setExportDetail("");
    }, []);

    const runRender = useCallback(async (): Promise<TimelineRenderOutcome> => {
        if (exportControllerRef.current) throw new Error("正在导出，请等待当前操作完成");
        onFeedback("");
        setExporting(true);
        const controller = new AbortController();
        exportControllerRef.current = controller;
        setExportPercent(0);
        setExportDetail("准备导出");
        const result = await executeTimelineRender({
            projectId,
            draft,
            nodes,
            controller,
            onProgress: (percent, detail) => {
                setExportPercent(percent);
                setExportDetail(detail);
            },
        });
        controller.signal.throwIfAborted();
        return result;
    }, [draft, nodes, projectId, onFeedback]);

    const handleExport = useCallback(async () => {
        if (exportControllerRef.current) return;
        try {
            const outcome = await runRender();
            finalizingExportRef.current = true;
            setFinalizingExport(true);
            setExportDetail("正在保存成片");
            const fileName = `${defaultBaseTitle}.mp4`;
            const saved = outcome.mode === "native"
                ? await downloadOwnedOrBrowserMedia({ fileName, resourceId: outcome.resourceId })
                : await saveOwnedOrBrowserVideoBlob(fileName, outcome.blob);
            if (saved === "saved") onFeedback("成片导出完成");
            if (saved === "download-started") onFeedback("已开始下载成片，可在浏览器下载列表查看。");
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "AbortError")) {
                onFeedback(error instanceof Error ? error.message : "导出失败");
            }
        } finally {
            finishExport();
        }
    }, [defaultBaseTitle, finishExport, onFeedback, message, runRender]);

    const handleExportFcpxml = useCallback(async () => {
        if (exportControllerRef.current) return;
        const controller = new AbortController();
        exportControllerRef.current = controller;
        onFeedback("");
        setExporting(true);
        setExportPercent(5);
        setExportDetail("准备剪辑工程包…");
        try {
            const outcome = await exportTimelineFcpxmlPackage({
                draft,
                nodes,
                title: defaultBaseTitle,
                signal: controller.signal,
                confirmOmissions: notes => new Promise<boolean>((resolve) => {
                    setExportDetail("等待确认工程兼容性");
                    const finish = (accepted: boolean) => {
                        controller.signal.removeEventListener("abort", stop);
                        resolve(accepted);
                    };
                    const stop = () => {
                        dialog.destroy();
                        finish(false);
                    };
                    const dialog = modal.confirm({
                        title: "部分效果需要在剪辑软件中重设",
                        content: notes.join("。") + "。工程包内会附上说明。如需保留渲染效果，请返回并导出 MP4。",
                        okText: "继续导出工程", cancelText: "返回时间线",
                        onOk: () => finish(true), onCancel: () => finish(false),
                    });
                    controller.signal.addEventListener("abort", stop, { once: true });
                }),
                onProgress: (percent, detail) => {
                    setExportPercent(percent);
                    setExportDetail(detail);
                },
                onSaving: () => {
                    finalizingExportRef.current = true;
                    setFinalizingExport(true);
                },
            });
            if (outcome.status === "download-started") onFeedback("已开始下载剪辑工程包，可在浏览器下载列表查看。");
            if (outcome.status === "saved") {
                message.success(`剪辑工程包已导出（${outcome.mediaCount} 个素材${outcome.subtitleCount ? `、${outcome.subtitleCount} 条字幕` : ""}），请解压后查看 README.txt`);
            }
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "AbortError")) {
                onFeedback(error instanceof Error ? error.message : "剪辑工程包导出失败");
            }
        } finally {
            finishExport();
        }
    }, [defaultBaseTitle, draft, finishExport, message, modal, nodes, onFeedback]);

    const handleCreateAssembledNode = useCallback(async () => {
        if (exportControllerRef.current) return;
        try {
            const outcome = await runRender();
            finalizingExportRef.current = true;
            setFinalizingExport(true);
            setExportDetail("正在保存新片段");
            const nextTitle = `${defaultBaseTitle}-新片段`;
            let created: CanvasNodeData | null = null;
            if (outcome.mode === "native") {
                if (!onCreateAssembledNodeFromResource) throw new Error("当前视图不支持直接绑定渲染结果");
                created = await onCreateAssembledNodeFromResource({
                    resourceId: outcome.resourceId,
                    title: nextTitle,
                    durationMs: outcome.durationMs,
                    width: outcome.width,
                    height: outcome.height,
                    size: outcome.size,
                });
            } else {
                created = await onCreateAssembledNode(outcome.blob, nextTitle);
            }
            if (created) message.success("已生成新视频片段并放到画布，可继续编辑字幕与样式");
        } catch (error) {
            if (!(error instanceof DOMException && error.name === "AbortError")) {
                onFeedback(error instanceof Error ? error.message : "生成新片段失败");
            }
        } finally {
            finishExport();
        }
    }, [defaultBaseTitle, finishExport, onFeedback, message, onCreateAssembledNode, onCreateAssembledNodeFromResource, runRender]);

    const abortExport = useCallback(() => {
        if (!finalizingExportRef.current) exportControllerRef.current?.abort();
    }, []);

    return {
        exporting,
        finalizingExport,
        exportPercent,
        exportDetail,
        isExportBusy: () => Boolean(exportControllerRef.current),
        isFinalizingExport: () => finalizingExportRef.current,
        abortExport,
        handleExport,
        handleExportFcpxml,
        handleCreateAssembledNode,
    };
}
