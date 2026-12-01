import { afterEach, describe, expect, test } from "bun:test";

import { BEEFTV_EVENTS, BEEFTV_SLOTS, definePiExtension, definePlugin, defineProvider } from "../../packages/plugin-sdk/index.js";
import { activate as activateTimelineSubtitleTools, buildPlainTranscriptFromTimeline, buildWebVttFromTimeline, tidySubtitleClips } from "../../plugin-packages/beeftv-plugin-timeline-subtitle-tools/client/index.js";
import { resolveToolbarTools, type ToolContext } from "@/lib/canvas/tool-registry";
import { clearActivePluginHost, createBeefTVPluginHost, getActivePluginHost } from "@/lib/plugins/plugin-host-runtime";
import { disposePluginContributions, getPluginCanvasNodeRenderer, getPluginSlotEntries, RUNTIME_SLOT_NAMES } from "@/lib/plugins/slot-registry";
import { buildAssetCardMenuItems } from "@/pages/assets/assets-grid-cards";
import type { Asset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { TimelineProject } from "@/types/timeline";

const cleanupIds: string[] = [];

afterEach(() => {
    while (cleanupIds.length > 0) {
        const id = cleanupIds.pop()!;
        disposePluginContributions(id);
        clearActivePluginHost(id);
    }
});

describe("@beeftv/plugin-sdk contract parity", () => {
    test("SDK BEEFTV_SLOTS stays 1:1 synchronized with runtime slot registry", () => {
        expect([...BEEFTV_SLOTS].sort()).toEqual([...RUNTIME_SLOT_NAMES].sort());
        expect(BEEFTV_SLOTS).toContain("timeline.toolbar");
        expect(BEEFTV_SLOTS).toContain("timeline.export");
        expect(BEEFTV_EVENTS).toContain("assistant.turnCompleted");
        const fn = () => {};
        expect(definePlugin(fn)).toBe(fn);
        const mod = { submit: async () => ({ status: "pending" as const }), query: async () => ({ status: "pending" as const }) };
        expect(defineProvider(mod)).toBe(mod);
        expect(definePiExtension(fn)).toBe(fn);
    });

    test("active plugin host cache exposes host to canvas.node and clears on deactivation", () => {
        const pluginId = "beeftv-plugin-contract-host-test";
        cleanupIds.push(pluginId);
        const host = createBeefTVPluginHost(pluginId, {
            apiVersion: "beeftv.plugin/v2",
            id: pluginId,
            name: "Host Test",
            version: "0.1.0",
            description: "test",
            permissions: ["ui.slot", "timeline.read", "timeline.write", "export.run", "media.read"],
            contributes: {},
        });
        expect(getActivePluginHost(pluginId)).toBe(host);
        expect(typeof host.media?.saveBlobToDisk).toBe("function");
        expect(typeof host.utils?.copyText).toBe("function");
        clearActivePluginHost(pluginId);
        expect(getActivePluginHost(pluginId)).toBeUndefined();
    });

    test("canvas.toolbar.selection forwards multi-selected node IDs and supports applicable/run", () => {
        const pluginId = "beeftv-plugin-selection-slot-test";
        cleanupIds.push(pluginId);
        const host = createBeefTVPluginHost(pluginId, {
            apiVersion: "beeftv.plugin/v2",
            id: pluginId,
            name: "Selection Test",
            version: "0.1.0",
            description: "test",
            permissions: ["ui.slot"],
            contributes: {},
        });

        let seenIds: string[] = [];
        host.contribute("canvas.toolbar.selection", {
            id: "multi-select-action",
            label: "批量标记",
            applicable: (ctx) => ctx.selectedNodeIds.length >= 2,
            run: (ctx) => {
                seenIds = ctx.selectedNodeIds;
            },
        });

        const nodeA: CanvasNodeData = { id: "node-a", type: CanvasNodeType.Text, title: "A", position: { x: 0, y: 0 }, size: { width: 100, height: 100 }, metadata: {} };
        const nodeB: CanvasNodeData = { id: "node-b", type: CanvasNodeType.Text, title: "B", position: { x: 200, y: 0 }, size: { width: 100, height: 100 }, metadata: {} };
        const ctx: ToolContext = {
            selectedCount: 2,
            selectedNodeTypes: new Set([CanvasNodeType.Text]),
            selectedNodeIds: ["node-a", "node-b"],
            selectedNodes: [nodeA, nodeB],
            selectedVideoCount: 0,
            canvasTool: "move",
            workspaceMode: "professional",
            isProjectLinked: false,
            canUndo: false,
            canRedo: false,
            extractingVideoFrames: false,
            extractingAudio: false,
            trimmingVideo: false,
            mergingVideos: false,
            addPanelOpen: false,
            appearancePanelOpen: false,
            settingsPanelOpen: false,
            handlers: {} as ToolContext["handlers"],
        };

        const tools = resolveToolbarTools("selection", ctx, null);
        const registered = tools.find((tool) => tool.label === "批量标记");
        expect(registered).toBeDefined();
        registered?.run(ctx);
        expect(seenIds).toEqual(["node-a", "node-b"]);
    });

    test("assets.itemActions passes Asset directly to onSelect matching SDK contract", () => {
        let received: Asset | null = null;
        const asset = {
            id: "asset-42",
            title: "分镜参考图",
            kind: "image",
            url: "https://example.com/a.png",
        } as unknown as Asset;
        const items = buildAssetCardMenuItems({
            asset: asset as never,
            folderOptions: [{ label: "未分类", value: "" }],
            pluginItemActions: [
                {
                    entryId: "demo:1",
                    payload: {
                        label: "插件处理",
                        onSelect: (item) => {
                            received = item;
                        },
                    },
                },
            ],
            onStartRename: () => {},
            onCopy: () => {},
            onDownload: () => {},
            onMoveToFolder: () => {},
            onOpenDeleteConfirm: () => {},
        });
        const pluginItem = items.find((item) => item && "key" in item && item.key === "plugin:demo:1");
        expect(pluginItem).toBeDefined();
        if (pluginItem && "onClick" in pluginItem && typeof pluginItem.onClick === "function") {
            pluginItem.onClick({} as never);
        }
        expect(received?.id).toBe("asset-42");
        expect(received?.title).toBe("分镜参考图");
    });

    test("reference plugin beeftv-plugin-timeline-subtitle-tools wires timeline.toolbar and timeline.export cleanly", async () => {
        const pluginId = "beeftv-plugin-timeline-subtitle-tools";
        cleanupIds.push(pluginId);
        const savedFiles: Array<{ fileName: string; text: string }> = [];
        const notifications: string[] = [];

        const host = createBeefTVPluginHost(pluginId, {
            apiVersion: "beeftv.plugin/v2",
            id: pluginId,
            name: "时间线字幕整理与导出",
            version: "0.1.0",
            description: "ref",
            permissions: ["ui.slot", "timeline.read", "timeline.write", "export.run", "media.read"],
            contributes: {},
        });
        host.ui.notify = (msg) => notifications.push(msg);
        host.media = {
            ...host.media,
            saveBlobToDisk: async (fileName, blob) => {
                savedFiles.push({ fileName, text: await blob.text() });
                return "saved";
            },
        };

        activateTimelineSubtitleTools(host as never);

        const toolbarEntries = getPluginSlotEntries("timeline.toolbar").filter((e) => e.pluginId === pluginId);
        const exportEntries = getPluginSlotEntries("timeline.export").filter((e) => e.pluginId === pluginId);
        expect(toolbarEntries).toHaveLength(1);
        expect(exportEntries).toHaveLength(2);

        const timeline: TimelineProject = {
            version: 2,
            durationMs: 6000,
            tracks: [
                { id: "track-video", kind: "video", label: "视频 1" },
                { id: "track-sub", kind: "subtitle", label: "字幕 1" },
            ],
            clips: [
                {
                    id: "sub-1",
                    kind: "subtitle",
                    nodeId: "node-1",
                    trackId: "track-sub",
                    startMs: 0,
                    durationMs: 4000,
                    text: "这是一段超过十八个字的长字幕测试，请帮我自动拆分成两段。",
                },
            ],
        };

        let committed: TimelineProject | null = null;
        await toolbarEntries[0].payload.onClick?.({
            projectId: "proj-1",
            projectTitle: "样片项目",
            timeline,
            nodes: [],
            selectedClipIds: [],
            playheadMs: 0,
            commitTimeline: (next) => {
                committed = next;
            },
        });
        expect(committed).not.toBeNull();
        expect(committed!.clips.length).toBeGreaterThanOrEqual(2);
        expect(committed!.clips.every((clip) => !clip.text?.endsWith("。"))).toBe(true);

        const vttEntry = exportEntries.find((e) => e.payload.id === "export-webvtt")!;
        await vttEntry.payload.onExport({
            projectId: "proj-1",
            projectTitle: "样片项目",
            timeline: committed!,
            nodes: [],
            selectedClipIds: [],
            playheadMs: 0,
            commitTimeline: () => {},
        });
        expect(savedFiles).toHaveLength(1);
        expect(savedFiles[0].fileName).toBe("样片项目.vtt");
        expect(savedFiles[0].text).toContain("WEBVTT");
        expect(savedFiles[0].text).toContain("00:00:00.000 -->");

        expect(buildWebVttFromTimeline(committed!)).toContain("WEBVTT");
        expect(buildPlainTranscriptFromTimeline(committed!).split("\n").length).toBeGreaterThanOrEqual(2);
        expect(tidySubtitleClips(committed!).changed).toBe(false);
        expect(notifications.length).toBeGreaterThanOrEqual(2);
    });

    test("canvas.node accepts SDK id-only payload and canvas.toolbar forwards defaultOrder/defaultVisible/disabled/active", () => {
        const pluginId = "beeftv-plugin-sdk-compat-test";
        cleanupIds.push(pluginId);
        const host = createBeefTVPluginHost(pluginId, {
            apiVersion: "beeftv.plugin/v2",
            id: pluginId,
            name: "SDK Compat Test",
            version: "0.1.0",
            description: "compat",
            permissions: ["ui.slot"],
            contributes: {},
        });

        const DemoNode = () => null;
        host.contribute("canvas.node", {
            id: "sdk-id-only-node",
            label: "SDK 节点",
            defaultTitle: "SDK 节点",
            render: DemoNode,
        });
        const renderer = getPluginCanvasNodeRenderer("sdk-id-only-node");
        expect(renderer?.pluginId).toBe(pluginId);
        expect(renderer?.contribution.type).toBe("sdk-id-only-node");
        expect(renderer?.contribution.component).toBe(DemoNode);

        host.contribute("canvas.toolbar.main", {
            id: "compat-tool",
            label: "扩展按钮",
            defaultOrder: 420,
            defaultVisible: true,
            disabled: (ctx) => ctx.selectedNodeIds.length === 0,
            active: (ctx) => ctx.selectedNodeIds.includes("node-a"),
            onClick: () => {},
        });
        const nodeA: CanvasNodeData = { id: "node-a", type: CanvasNodeType.Text, title: "A", position: { x: 0, y: 0 }, size: { width: 100, height: 100 }, metadata: {} };
        const ctx: ToolContext = {
            selectedCount: 1,
            selectedNodeTypes: new Set([CanvasNodeType.Text]),
            selectedNodeIds: ["node-a"],
            selectedNodes: [nodeA],
            selectedVideoCount: 0,
            canvasTool: "move",
            workspaceMode: "professional",
            isProjectLinked: false,
            canUndo: false,
            canRedo: false,
            extractingVideoFrames: false,
            extractingAudio: false,
            trimmingVideo: false,
            mergingVideos: false,
            addPanelOpen: false,
            appearancePanelOpen: false,
            settingsPanelOpen: false,
            handlers: {} as ToolContext["handlers"],
        };
        const tools = resolveToolbarTools("main", ctx, null);
        const tool = tools.find((item) => item.label === "扩展按钮");
        expect(tool).toBeDefined();
        expect(tool?.defaultOrder).toBe(420);
        expect(tool?.disabled?.(ctx)).toBe(false);
        expect(tool?.active?.(ctx)).toBe(true);
        expect(tool?.disabled?.({ ...ctx, selectedNodeIds: [], selectedNodes: [], selectedCount: 0 })).toBe(true);
    });

    test("tidySubtitleClips never extends past original clip end when splitting short-duration long text", () => {
        const timeline: TimelineProject = {
            version: 2,
            durationMs: 3000,
            tracks: [{ id: "track-sub", kind: "subtitle", label: "字幕 1" }],
            clips: [
                {
                    id: "sub-short",
                    kind: "subtitle",
                    nodeId: "node-1",
                    trackId: "track-sub",
                    startMs: 100,
                    durationMs: 1300,
                    text: "第一段很长的字幕文案内容，第二段也很长的字幕文案内容，第三段同样非常长的字幕文案内容。",
                },
                {
                    id: "sub-next",
                    kind: "subtitle",
                    nodeId: "node-1",
                    trackId: "track-sub",
                    startMs: 1400,
                    durationMs: 1000,
                    text: "下一条字幕",
                },
            ],
        };
        const { changed, timeline: next } = tidySubtitleClips(timeline);
        expect(changed).toBe(true);
        const splitSubs = next.clips.filter((c) => c.id.startsWith("sub-short"));
        expect(splitSubs).toHaveLength(2);
        const lastSplit = splitSubs[splitSubs.length - 1];
        expect(lastSplit.startMs + lastSplit.durationMs).toBe(1400);
        expect(splitSubs.every((c) => c.durationMs >= 600)).toBe(true);
    });
});
