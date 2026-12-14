import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { CanvasSubtitleDialog } from "@/components/canvas/canvas-subtitle-dialog";
import { CanvasTimelineDialog } from "../../src/components/canvas/canvas-timeline-dialog";
import { getAntThemeConfig } from "@/lib/app-theme";
import { createBeefTVPluginHost } from "@/lib/plugins/plugin-host-runtime";
import { applySkinTheme } from "@/lib/skin-themes";
import { useActiveTheme, useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { defaultConfig } from "@/stores/use-config-store";
import { activate as activateReferenceTimelinePlugin } from "../../../plugin-packages/beeftv-plugin-timeline-subtitle-tools/client/index.js";
import { receipt } from "./timeline-ui-runtime";
import type { CanvasNodeData } from "../../src/types/canvas";
import type { TimelineProject } from "../../src/types/timeline";

const project: TimelineProject = {
    version: 2, durationMs: 6000,
    tracks: ["video", "voice", "bgm"].map((id, order) => ({ id, kind: id === "video" ? "video" : "audio", label: id, order })),
    clips: ["video", "voice", "bgm"].map((id) => ({
        id, nodeId: id, trackId: id, kind: id === "video" ? "video" : "audio",
        startMs: id === "voice" ? 1000 : 0, durationMs: id === "voice" ? 2000 : 6000,
        directMedia: { id, kind: id === "video" ? "video" : "audio", title: id, storageKey: `resource:res-${id}`, content: `data:${id === "video" ? "video/mp4" : "audio/wav"};base64,AA==` },
    })),
};
const node = { id: "video", type: "video", title: "测试成片", metadata: {}, x: 0, y: 0, width: 320, height: 180 } as CanvasNodeData;
// 报障场景（需求表 reczz28SFuiwD5Z7）：视频轨上首尾紧贴的两个片段，第一个片段右侧没有空隙。
const dragProject: TimelineProject = {
    version: 2, durationMs: 8000,
    tracks: [{ id: "video", kind: "video", label: "视频1", order: 0 }, { id: "voice", kind: "audio", label: "音频1", order: 1 }],
    clips: [
        { id: "clip-first", kind: "video", nodeId: "first", trackId: "video", startMs: 0, durationMs: 4000, sourceDurationMs: 4000, title: "首个素材" },
        { id: "clip-second", kind: "video", nodeId: "second", trackId: "video", startMs: 4000, durationMs: 4000, title: "第二个素材" },
    ],
};
const dragNode = { id: "first", type: "video", title: "首个素材", metadata: {}, x: 0, y: 0, width: 320, height: 180 } as CanvasNodeData;
const subtitleNode = {
    id: "subtitle-video", type: "video", title: "字幕测试视频", x: 0, y: 0, width: 320, height: 180,
    metadata: { subtitleEntries: [{ index: 1, startMs: 0, endMs: 2000, text: "第一句字幕内容" }] },
} as CanvasNodeData;
function SubtitleThemeHarness() {
    const theme = useActiveTheme();
    useLayoutEffect(() => {
        document.documentElement.classList.toggle("dark", theme === "dark");
        applySkinTheme("classic", theme);
    }, [theme]);
    return (
        <ConfigProvider theme={getAntThemeConfig(theme === "dark")}>
            <App>
                <CanvasSubtitleDialog node={subtitleNode} open projectId="fixture" config={defaultConfig} onClose={() => root.unmount()} onSave={() => {}} />
            </App>
        </ConfigProvider>
    );
}
HTMLAnchorElement.prototype.click = function () { receipt.downloads++; };
const root = createRoot(document.getElementById("root")!);
Object.assign(window, {
    timelineFixture: {
        receipt,
        unmount: () => root.unmount(),
        setTheme: (theme: "dark" | "light") => useCanvasThemeStore.setState({ active: true, theme, followGlobal: false }),
    },
});
const pluginDemoNode = {
    id: "plugin-video-1",
    type: "video",
    title: "首个素材",
    x: 0,
    y: 0,
    width: 320,
    height: 180,
    metadata: {
        subtitleEntries: [
            { index: 1, startMs: 0, endMs: 5000, text: "这是一段超过十八个字的长字幕测试，请帮我自动拆分成两段。" },
        ],
    },
} as CanvasNodeData;
const pluginDemoProject: TimelineProject = {
    version: 2, durationMs: 6000,
    tracks: [
        { id: "video", kind: "video", label: "视频1", order: 0 },
        { id: "sub", kind: "subtitle", label: "字幕1", order: 1 },
    ],
    clips: [
        { id: "clip-v1", kind: "video", nodeId: "plugin-video-1", trackId: "video", startMs: 0, durationMs: 6000, sourceDurationMs: 6000, title: "首个素材" },
        { id: "clip-sub-long", kind: "subtitle", nodeId: "plugin-video-1", trackId: "sub", startMs: 0, durationMs: 5000, text: "这是一段超过十八个字的长字幕测试，请帮我自动拆分成两段。" },
    ],
};
const pluginExportedFiles: Array<{ fileName: string; text: string }> = [];

const mode = new URLSearchParams(location.search).get("mode");
if (mode === "timeline-plugins") {
    const host = createBeefTVPluginHost("beeftv-plugin-timeline-subtitle-tools", {
        apiVersion: "beeftv.plugin/v2",
        id: "beeftv-plugin-timeline-subtitle-tools",
        name: "时间线字幕整理与导出",
        version: "0.1.0",
        description: "ref",
        permissions: ["ui.slot", "timeline.read", "timeline.write", "export.run", "media.read"],
        contributes: {},
    });
    host.media = {
        ...host.media,
        saveBlobToDisk: async (fileName: string, blob: Blob) => {
            pluginExportedFiles.push({ fileName, text: await blob.text() });
            return "saved";
        },
    };
    activateReferenceTimelinePlugin(host as never);
    // Also register a deliberately throwing custom render slot to prove TimelinePluginSlotBoundary isolates it.
    host.contribute("timeline.toolbar", {
        id: "broken-render-slot",
        label: "损坏插件渲染",
        render: () => {
            throw new Error("simulated plugin render crash");
        },
    });
    Object.assign((window as unknown as { timelineFixture: Record<string, unknown> }).timelineFixture, {
        pluginExportedFiles,
    });
}
const subtitleSyncVideoNode = {
    id: "sync-video-1",
    type: "video",
    title: "口播镜头",
    x: 0,
    y: 0,
    width: 320,
    height: 180,
    metadata: {
        content: "https://example.com/sync-video-1.mp4",
        storageKey: "resource:res-sync-video-1",
        durationMs: 20_000,
        subtitleEntries: [{ index: 1, startMs: 5_000, endMs: 12_000, text: "原有字幕台词" }],
    },
} as CanvasNodeData;
const subtitleSyncProject: TimelineProject = {
    version: 2,
    durationMs: 20_000,
    updatedAt: "2026-12-14T00:00:00.000Z",
    tracks: [
        { id: "video-1", kind: "video", label: "视频 1", order: 0 },
        { id: "subtitle-1", kind: "subtitle", label: "字幕 1", order: 1 },
    ],
    clips: [
        { id: "clip-sync-v1", kind: "video", nodeId: "sync-video-1", trackId: "video-1", startMs: 0, durationMs: 20_000, sourceStartMs: 0, sourceDurationMs: 20_000, title: "口播镜头" },
        { id: "clip-sync-sub-1", kind: "subtitle", nodeId: "sync-video-1", trackId: "subtitle-1", startMs: 5_000, durationMs: 7_000, text: "原有字幕台词" },
    ],
};
const renderBody = () => {
    if (mode === "subtitle-sync") {
        return (
            <App>
                <CanvasTimelineDialog
                    projectId="subtitle-sync-proj"
                    node={subtitleSyncVideoNode}
                    nodes={[subtitleSyncVideoNode]}
                    timeline={subtitleSyncProject}
                    open
                    onClose={() => root.unmount()}
                    onSave={(saved) => { receipt.saved.push(saved); }}
                    onSaveSubtitles={(nodeId, entries, style) => { receipt.savedSubtitles.push({ nodeId, entries, style }); }}
                    onUploadLocalFiles={async () => []}
                    onCreateAssembledNode={async () => { receipt.created++; return subtitleSyncVideoNode; }}
                />
            </App>
        );
    }
    if (mode === "timeline-plugins") {
        return (
            <App>
                <CanvasTimelineDialog
                    projectId="plugin-demo-proj"
                    node={pluginDemoNode}
                    nodes={[pluginDemoNode]}
                    timeline={pluginDemoProject}
                    open
                    onClose={() => root.unmount()}
                    onSave={(timeline) => { receipt.saved.push(timeline); }}
                    onSaveSubtitles={() => {}}
                    onUploadLocalFiles={async () => []}
                    onCreateAssembledNode={async () => { receipt.created++; return dragNode; }}
                />
            </App>
        );
    }
    if (mode === "subtitle-theme") return <SubtitleThemeHarness />;
    if (mode === "canvas-empty-native") {
        return (
            <App>
                <CanvasTimelineDialog
                    projectId="canvas-empty-1"
                    node={null}
                    nodes={[]}
                    timeline={null}
                    open
                    onClose={() => root.unmount()}
                    onSave={(saved) => { receipt.saved.push(saved); }}
                    onSaveSubtitles={() => {}}
                    onUploadLocalFiles={async (files) => files.map((file, index) => {
                        const isImage = file.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(file.name);
                        const isAudio = file.type.startsWith("audio/") || /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(file.name);
                        const kind = isImage ? "image" : isAudio ? "audio" : "video";
                        const id = `${kind}-${index + 1}`;
                        return {
                            id,
                            kind,
                            title: file.name.replace(/\.[^.]+$/, ""),
                            storageKey: `resource:res-${id}`,
                            mimeType: file.type || (isImage ? "image/png" : isAudio ? "audio/mp4" : "video/mp4"),
                            durationMs: isImage ? 3000 : 4000,
                            width: isImage ? 1080 : isAudio ? undefined : 1920,
                            height: isImage ? 1920 : isAudio ? undefined : 1080,
                        };
                    })}
                    onCreateAssembledNode={async () => { receipt.created++; return node; }}
                    onCreateAssembledNodeFromResource={async (input) => {
                        receipt.createdResources.push(input);
                        return { ...node, id: "native-node-1", title: input.title };
                    }}
                />
            </App>
        );
    }
    return (
        <App>
            {mode === "canvas-drag" || mode === "canvas-layout" || mode === "canvas-mobile" ? (
                <CanvasTimelineDialog
                    node={dragNode}
                    nodes={[]}
                    timeline={dragProject}
                    open
                    onClose={() => root.unmount()}
                    onSave={(timeline) => { receipt.saved.push(timeline); }}
                    onSaveSubtitles={() => {}}
                    onUploadLocalFiles={async () => []}
                    onCreateAssembledNode={async () => { receipt.created++; return dragNode; }}
                />
            ) : (
                <CanvasTimelineDialog
                    projectId="canvas-fixture-1"
                    node={node}
                    nodes={[]}
                    timeline={project}
                    open
                    onClose={() => root.unmount()}
                    onSave={() => {}}
                    onSaveSubtitles={() => {}}
                    onUploadLocalFiles={async () => []}
                    onCreateAssembledNode={async () => { receipt.created++; return node; }}
                    onCreateAssembledNodeFromResource={async (input) => {
                        receipt.createdResources.push(input);
                        return { ...node, id: "native-node-1", title: input.title };
                    }}
                />
            )}
        </App>
    );
};
root.render(renderBody());
