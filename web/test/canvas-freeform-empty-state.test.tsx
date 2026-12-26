import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasFreeformEmptyState } from "@/components/canvas/canvas-short-drama-entry";
import { CanvasCreateMenu, type CanvasCreateCommand } from "@/components/canvas/canvas-create-menu";
import { CanvasNodeContent } from "@/components/canvas/canvas-node-content";
import { canvasThemes } from "@/lib/canvas-theme";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { resolveAddNodeMenuCommands, type AddNodeMenuContext } from "@/lib/canvas/tool-registry";
import { DIRECTOR_3D_PLUGIN_ID } from "@/lib/plugins/builtin/director-3d-plugin";
import { createRef } from "react";

const commands: CanvasCreateCommand[] = [
    { id: "script", label: "脚本", icon: null, section: "node", onClick: () => {} },
    { id: "image", label: "图片", icon: null, section: "node", onClick: () => {} },
    { id: "video", label: "视频", icon: null, section: "node", onClick: () => {} },
    { id: "audio", label: "音频", icon: null, section: "node", onClick: () => {} },
];

describe("qisiTV freeform canvas empty state", () => {
    test("exposes the double-click hint without obsolete quick starts", () => {
        const markup = renderToStaticMarkup(<CanvasFreeformEmptyState commands={commands} />);
        expect(markup).toContain("双击画布");
        expect(markup).toContain("自由生成节点");
        expect(markup).toContain("点击可显示/隐藏画布上的连线");
        expect(markup).toContain('aria-label="关闭连线提示"');
        for (const label of ["故事脚本生成", "角色三视图", "全能参考生视频", "音频生视频"]) expect(markup).not.toContain(label);
        expect(markup).not.toContain('aria-label="添加第一项"');
        // 空状态只是视觉引导，不能把中心空白区域标成 no-zoom，否则会吞掉
        // InfiniteCanvas 用来打开 LibTV 添加节点面板的双击事件。
        expect(markup).not.toContain("data-canvas-no-zoom");
    });

    test("专注模式提供可操作的入口，隐藏不可用命令和指向已收起工具栏的提示", () => {
        const options: CanvasCreateCommand[] = [
            { id: "text", icon: null, label: "文本", section: "node", onClick: () => {} },
            { id: "upload", icon: null, label: "上传", section: "resource", onClick: () => {} },
        ];
        const html = renderToStaticMarkup(<CanvasFreeformEmptyState commands={options} focusMode />);
        expect(html).toContain("导入素材");
        expect(html).toContain("添加文本");
        expect(html).not.toContain("关闭连线提示");
        expect(html).not.toContain("sr-only");
        const disabled = renderToStaticMarkup(<CanvasFreeformEmptyState commands={[{ ...options[0]!, disabledReason: "只读" }]} />);
        expect(disabled).not.toContain("添加文本");
        expect(disabled).not.toContain("导入素材");
    });

    test("does not reintroduce quick starts when an optional command is unavailable", () => {
        const markup = renderToStaticMarkup(<CanvasFreeformEmptyState commands={commands.filter((command) => command.id !== "audio")} />);
        expect(markup).not.toContain("故事脚本生成");
        expect(markup).not.toContain("音频生视频");
    });

    test("renders the minimal empty text node state", () => {
        const node: CanvasNodeData = { id: "text-1", type: CanvasNodeType.Text, title: "文本节点 1", position: { x: 0, y: 0 }, width: 350, height: 350, metadata: { content: "", status: "idle" } };
        const markup = renderToStaticMarkup(<CanvasNodeContent node={node} theme={canvasThemes.dark} isEditingContent={false} textareaRef={createRef<HTMLTextAreaElement>()} isBatchRoot={false} batchCount={0} batchExpanded={false} batchOpening={false} batchRecovering={false} onContentChange={() => {}} onStopEditing={() => {}} mentionReferences={[]} />);
        for (const label of ["自己编写内容", "文生视频", "图片反推提示词", "文字生音乐"]) expect(markup).not.toContain(label);
        for (const label of ["GVLM 3.1", "GVLM3.1", "6 积分", "6积分"]) expect(markup).not.toContain(label);
        expect(markup).toContain("canvas-node-empty-text-mark");
        expect(markup).toContain("canvas-node-text-footer");
        expect(markup).toContain("pointer-events-none");
        expect(markup).toContain("aria-hidden");
    });

    test("does not invent a model or price when empty text metadata names one", () => {
        const node: CanvasNodeData = { id: "text-2", type: CanvasNodeType.Text, title: "文本节点 2", position: { x: 0, y: 0 }, width: 350, height: 350, metadata: { content: "", status: "idle", model: "GVLM 3.1" } };
        const markup = renderToStaticMarkup(<CanvasNodeContent node={node} theme={canvasThemes.dark} isEditingContent={false} textareaRef={createRef<HTMLTextAreaElement>()} isBatchRoot={false} batchCount={0} batchExpanded={false} batchOpening={false} batchRecovering={false} onContentChange={() => {}} onStopEditing={() => {}} mentionReferences={[]} />);
        expect(markup).not.toContain("GVLM 3.1");
        expect(markup).not.toContain("6 积分");
    });

    test("renders the primary nodes without 3D director by default and preserves resource entries", () => {
        const noop = () => {};
        const context: AddNodeMenuContext = {
            workspaceMode: "professional",
            isProjectLinked: false,
            handlers: {
                onAddText: noop, onAddImage: noop, onAddVideo: noop, onAddAudio: noop, onAddScript: noop,
                onAddFolder: noop, onAddDrawing: noop, onAddWorkflow: noop, onAddExtensionNode: noop,
                onChooseStyle: noop, onOpenDirector: noop, onUpload: noop, onOpenMyAssets: noop, onOpenProjectCharacters: noop,
            },
        };
        const menu = resolveAddNodeMenuCommands(context);
        const markup = renderToStaticMarkup(<CanvasCreateMenu layout="list" commands={menu.map(command => ({
            ...command, onClick: () => command.run(context),
        }))} />);
        const labels = [...markup.matchAll(/<button[^>]* title="([^"]+)"/g)].map(match => match[1]);
        expect(labels).toEqual(["图片", "视频", "文本", "音频", "分镜脚本", "绘图", "文件夹", "批量创作表", "上传", "主体卡 / 角色卡", "从生成历史选择", "素材库"]);
        expect(markup).not.toContain("添加节点");
        expect(markup).not.toContain("搜索节点");
        expect(markup).toMatch(/<details[^>]*>.*?更多节点.*?绘图.*?<\/details>/);
    });

    test("exposes the director entry only when the 3D director plugin is enabled in professional mode", () => {
        let opened = false;
        const noop = () => {};
        const context: AddNodeMenuContext = {
            workspaceMode: "professional",
            isProjectLinked: false,
            enabledPluginIds: new Set([DIRECTOR_3D_PLUGIN_ID]),
            handlers: {
                onAddText: noop, onAddImage: noop, onAddVideo: noop, onAddAudio: noop, onAddScript: noop,
                onAddFolder: noop, onAddDrawing: noop, onAddWorkflow: noop, onAddExtensionNode: noop,
                onChooseStyle: noop, onOpenDirector: () => { opened = true; }, onUpload: noop, onOpenMyAssets: noop, onOpenProjectCharacters: noop,
            },
        };
        const director = resolveAddNodeMenuCommands(context).find((command) => command.id === "director");
        expect(director).toBeDefined();
        expect(director?.disabledReason).toBeUndefined();
        expect(director?.badge).toBeUndefined();
        director?.run(context);
        expect(opened).toBe(true);
        expect(resolveAddNodeMenuCommands({ ...context, enabledPluginIds: new Set() }).some((command) => command.id === "director")).toBe(false);
        expect(resolveAddNodeMenuCommands({ ...context, workspaceMode: "simple" }).some((command) => command.id === "director")).toBe(false);
    });
});
