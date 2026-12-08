import { Clock3, Folder, FolderOpen, Layers3, Palette, UploadCloud, UserRound, Workflow } from "lucide-react";

import { getNodeIcon, getNodeLabel } from "@/lib/canvas/node-registry";
import { registerAddNodeMenuCommands, type AddNodeMenuCommand } from "@/lib/canvas/tool-registry";
import { DIRECTOR_3D_PLUGIN_ID } from "@/lib/plugins/builtin/director-3d-plugin";
import { CanvasNodeType } from "@/types/canvas";

/** 真正创建节点的命令，文案与图标统一取自节点注册表。 */
function nodeCommand(type: CanvasNodeType, rest: Omit<AddNodeMenuCommand, "id" | "label" | "icon" | "section">): AddNodeMenuCommand {
    return { id: type, label: getNodeLabel(type), icon: getNodeIcon(type), section: "node", ...rest };
}

export const addNodeMenuCommands: AddNodeMenuCommand[] = [
    // 项目级动作不占用节点网格，创作节点保持统一排列。
    { id: "style", label: "项目画风", icon: <Palette />, section: "project", defaultOrder: 10, applicable: (ctx) => !ctx.isProjectLinked, run: (ctx) => ctx.handlers.onChooseStyle() },
    // 创作节点
    nodeCommand(CanvasNodeType.Image, { defaultOrder: 10, run: (ctx) => ctx.handlers.onAddImage() }),
    nodeCommand(CanvasNodeType.Video, { defaultOrder: 20, run: (ctx) => ctx.handlers.onAddVideo() }),
    nodeCommand(CanvasNodeType.Text, { defaultOrder: 30, run: (ctx) => ctx.handlers.onAddText() }),
    nodeCommand(CanvasNodeType.Audio, { defaultOrder: 40, applicable: (ctx) => ctx.workspaceMode !== "simple", run: (ctx) => ctx.handlers.onAddAudio() }),
    // 3D 导演台已插件化（默认关闭）；仅在插件启用后出现在新建节点菜单中。
    { id: "director", label: "导演台", icon: <Layers3 />, section: "node", defaultOrder: 50, applicable: (ctx) => ctx.workspaceMode !== "simple" && Boolean(ctx.enabledPluginIds?.has(DIRECTOR_3D_PLUGIN_ID)), run: (ctx) => ctx.handlers.onOpenDirector() },
    nodeCommand(CanvasNodeType.Script, { defaultOrder: 80, run: (ctx) => ctx.handlers.onAddScript() }),
    nodeCommand(CanvasNodeType.Drawing, { defaultOrder: 90, run: (ctx) => ctx.handlers.onAddDrawing() }),
    { id: "folder", label: "文件夹", icon: <Folder />, section: "node", defaultOrder: 95, run: (ctx) => ctx.handlers.onAddFolder() },
    nodeCommand(CanvasNodeType.BatchTable, { defaultOrder: 100, run: (ctx) => ctx.handlers.onAddExtensionNode(CanvasNodeType.BatchTable) }),
    { id: "workflow", label: "生成配置", icon: <Workflow />, section: "workflow", defaultOrder: 10, applicable: (ctx) => ctx.workspaceMode !== "simple", run: (ctx) => ctx.handlers.onAddWorkflow() },
    // 导入资源
    { id: "upload", label: "上传", icon: <UploadCloud />, section: "resource", defaultOrder: 10, run: (ctx) => ctx.handlers.onUpload() },
    { id: "project-character", label: "主体卡 / 角色卡", icon: <UserRound />, section: "resource", defaultOrder: 20, run: (ctx) => ctx.handlers.onOpenProjectCharacters() },
    { id: "generation-history", label: "从生成历史选择", icon: <Clock3 />, section: "resource", defaultOrder: 30, run: (ctx) => ctx.handlers.onOpenGenerationHistory() },
    { id: "assets", label: "素材库", icon: <FolderOpen />, section: "resource", defaultOrder: 40, applicable: (ctx) => !ctx.isProjectLinked, run: (ctx) => ctx.handlers.onOpenMyAssets() },
];

registerAddNodeMenuCommands(addNodeMenuCommands);
