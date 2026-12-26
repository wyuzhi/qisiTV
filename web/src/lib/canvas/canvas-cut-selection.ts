import { getFrameChildIds, isFrameNode } from "./canvas-frame";
import { isFileUploadInProgress } from "./canvas-node-metadata-contract";
import { hasCancellableCanvasNodeTask } from "./canvas-node-task-state";
import { removeCanvasNodes } from "./canvas-project-domain";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export function cutCanvasSelection(
    nodes: CanvasNodeData[], selection: ReadonlySet<string>,
    copy: (ids: Set<string>) => boolean | undefined, remove: (ids: Set<string>) => void,
) {
    if (!selection.size) return;
    const byId = new Map(nodes.map(node => [node.id, node]));
    const ids = new Set(selection);
    // Deleting a frame normally detaches its children. A cut must move the
    // same set that paste will restore, including any nested groups.
    for (const id of ids) {
        const node = byId.get(id);
        if (!node) return "选区已变化，请重新选择节点。";
        if (isFrameNode(node)) for (const child of getFrameChildIds(id, nodes)) ids.add(child);
        if (isFileUploadInProgress(node.metadata)) return "文件正在导入，请等原件保存完成再剪切。";
        if (node.metadata?.locked) return "选区内有锁定节点，请先解锁再剪切。";
        if (node.type === CanvasNodeType.Drawing && node.metadata?.drawingId) return "绘图原稿需单独保存，请使用复制并确认副本后再移除原稿。";
        const run = node.metadata?.reusableWorkflow;
        if (hasCancellableCanvasNodeTask(node) || run?.intent || ["queued", "running"].includes(run?.run?.status || "")
            || node.metadata?.generationBatches?.some(batch => batch.items.some(item => ["waiting", "submitting", "queued", "running"].includes(item.status)))) {
            return "所选节点仍有任务，请在取回结果后再剪切。";
        }
    }
    const { removedIds } = removeCanvasNodes(nodes, ids);
    if ([...removedIds].some(id => !ids.has(id))) return "剪切会影响未选中的节点，请选中完整工作流或整组素材。";
    try {
        if (!copy(ids)) return "画布剪贴板空间不足，已保留原节点。请减少选中的节点。";
    } catch {
        return "无法写入画布剪贴板，已保留原节点。";
    }
    remove(ids);
}
