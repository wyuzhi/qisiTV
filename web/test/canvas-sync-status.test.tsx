import { describe, expect, test } from "bun:test";
import { browserFolderSyncView, canvasSyncStatusView, engineFolderSyncView } from "@/pages/canvas/canvas-sync-status";
import type { EngineFolderStatus } from "@/services/browser-engine-migration";
import type { ProjectFolderState } from "@/services/browser-project-folder";

test("没有文件夹接口时提示备份和隐私窗口风险，不建议无法执行的目录操作", () => {
    const folder: ProjectFolderState = { supported: false, ready: false, status: "unsupported", rootName: "", projectDirectories: {}, deletedProjectIds: [] };
    const view = canvasSyncStatusView({ phase: "done" });
    const saved = browserFolderSyncView(view, { phase: "done", storageTarget: "browser-cache" }, folder, "canvas");
    expect(saved.label).toBe("仅保存在此浏览器");
    expect(saved.note).toContain("关闭隐私窗口");
    expect(saved.note).toContain("下载当前内容");
    expect(saved.note).not.toContain("选择本机文件夹");
    const pending = browserFolderSyncView(view, undefined, folder, "canvas");
    expect(pending.tone).toBe("saving");
    expect(pending.label).not.toContain("文件夹");
});

test("浏览器暂存与项目目录落盘分别确认，不把目录选择或旧进度当成已写入", () => {
    const view = canvasSyncStatusView({ phase: "done" });
    const unselected: ProjectFolderState = { supported: true, ready: false, status: "unselected", rootName: "", projectDirectories: {}, deletedProjectIds: [] };
    const folder: ProjectFolderState = { ...unselected, ready: true, status: "ready", rootName: "projects", projectDirectories: { canvas: "qisitv-canvas" } };
    expect(browserFolderSyncView(view, { phase: "done", storageTarget: "browser-cache" }, unselected, "canvas").label).toBe("仅保存在此浏览器");
    expect(browserFolderSyncView(view, { phase: "done", storageTarget: "browser-cache" }, folder, "canvas").label).toBe("仅保存在此浏览器");
    expect(browserFolderSyncView(view, { phase: "done", storageTarget: "project-folder" }, folder, "canvas")).toMatchObject({ label: "已写入项目文件夹", detail: "projects/qisitv-canvas" });
    expect(browserFolderSyncView(view, { phase: "done", storageTarget: "project-folder" }, unselected, "canvas").label).not.toBe("已写入项目文件夹");
    expect(browserFolderSyncView(view, undefined, folder, "canvas").label).not.toBe("已写入项目文件夹");
    expect(browserFolderSyncView(canvasSyncStatusView({ phase: "error" }), { phase: "error", storageTarget: "browser-cache" }, folder, "canvas").tone).toBe("failed");
    const expired: ProjectFolderState = { ...folder, ready: false, status: "permission-required" };
    expect(browserFolderSyncView(view, { phase: "done", storageTarget: "project-folder" }, expired, "canvas"))
        .toMatchObject({ label: "文件夹需重新授权", tone: "failed" });
    expect(browserFolderSyncView(view, { phase: "done", storageTarget: "browser-cache" }, expired, "draft").label).toBe("仅保存在此浏览器");
    const denied = { phase: "error" as const, message: "项目文件夹权限已失效，请点击重新授权后再保存" };
    expect(browserFolderSyncView(canvasSyncStatusView(denied), denied, folder, "canvas")).toMatchObject({ tone: "failed", detail: denied.message, action: "retry-save" });
});

test("引擎已保存不等于项目目录已落盘，错误与待写状态必须持续可见", () => {
    const saved = canvasSyncStatusView({ phase: "done" });
    const folder: EngineFolderStatus = { canvasId: "canvas", workspaceId: "workspace", directory: "qisitv-canvas", state: "ready", revision: 7, exportedRevision: 7, pending: false, error: "", legacyReceipts: 0 };
    expect(engineFolderSyncView(saved).tone).toBe("saving");
    expect(engineFolderSyncView(saved, { ...folder, pending: true }).tone).toBe("saving");
    expect(engineFolderSyncView(saved, { ...folder, exportedRevision: 6 }).tone).toBe("saving");
    expect(engineFolderSyncView(saved, { ...folder, state: "error", error: "媒体未落盘" })).toMatchObject({ tone: "failed", detail: "媒体未落盘" });
    expect(engineFolderSyncView(saved, folder, "引擎已断开").tone).toBe("failed");
    expect(engineFolderSyncView(saved, folder).label).toBe("已写入项目文件夹");
    expect(engineFolderSyncView(canvasSyncStatusView({ phase: "saving" }), folder).tone).toBe("saving");
});

describe("本地画布保存状态", () => {
    test("排队和提交中都显示正在保存，不提前说已保存", () => {
        for (const phase of ["pending", "saving", "uploading"] as const) {
            expect(canvasSyncStatusView({ phase })).toEqual({ label: "正在保存", tone: "saving", detail: "正在保存到本机。" });
        }
    });

    test("服务端接受后才显示已保存在本地", () => {
        expect(canvasSyncStatusView({ phase: "done", message: "画布已保存" })).toEqual({ label: "已保存在本地", tone: "saved", detail: "画布已保存在本机。" });
        expect(canvasSyncStatusView(undefined).label).toBe("已保存在本地");
    });

    test("保存失败时说明修改还在本机，并给出重试", () => {
        expect(canvasSyncStatusView({ phase: "error", message: "保存没有完成，修改仍保留在本机。" })).toEqual({
            label: "保存失败",
            tone: "failed",
            detail: "保存没有完成，修改仍保留在本机。",
            action: "retry-save",
        });
    });

    test("历史 conflict phase 不会锁定界面，回退显示已保存在本地", () => {
        expect(canvasSyncStatusView({ phase: "conflict", message: "旧状态" })).toEqual({
            label: "已保存在本地",
            tone: "saved",
            detail: "画布已保存在本机。",
        });
    });
});
