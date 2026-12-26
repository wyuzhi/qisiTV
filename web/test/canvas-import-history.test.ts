import { expect, test } from "bun:test";
import { canvasAppearanceForTheme } from "@/lib/canvas/canvas-appearance";
import { createCanvasHistoryPatch, type CanvasHistorySnapshot } from "@/pages/canvas/use-canvas-history";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const node: CanvasNodeData = {
    id: "script-1", type: CanvasNodeType.Text, title: "剧本", position: { x: 80, y: 60 }, width: 320, height: 180,
    metadata: { content: "第一幕", status: "success" }, updatedAt: "2026-11-01T00:00:00.000Z",
};
const base: CanvasHistorySnapshot = {
    nodes: [node], connections: [], chatSessions: [], activeChatId: null,
    canvasAppearance: canvasAppearanceForTheme("dark"), backgroundMode: "grid", showImageInfo: false,
};
const stamped = { ...node, position: { ...node.position }, metadata: { ...node.metadata }, updatedAt: "2026-11-01T00:00:00.080Z" };

test("原件落盘后的时间戳回填不再占一次撤销，真正的编辑仍可撤销", () => {
    const patch = (next: CanvasNodeData) => createCanvasHistoryPatch(base, { ...base, nodes: [next] });
    expect(patch(stamped)).toBeNull();
    for (const changed of [
        { ...stamped, title: "第二版" },
        { ...stamped, height: 480 },
        { ...stamped, position: { x: 5, y: 60 } },
        { ...stamped, metadata: { ...node.metadata, content: "第二幕" } },
        { ...stamped, metadata: { ...node.metadata, storageKey: "file:changed" } },
    ]) expect(patch(changed)?.nodes?.changes).toEqual([{ id: node.id, before: node, after: changed }]);
});

test("并发导入时，另一批已完成节点的回填不混入新一批", () => {
    const added = { ...node, id: "new" };
    const patch = createCanvasHistoryPatch(base, { ...base, nodes: [stamped, added] });
    expect(patch?.nodes?.changes.map(item => item.id)).toEqual(["new"]);
    expect(patch?.nodes?.beforeOrder).toEqual([node.id]);
    expect(patch?.nodes?.afterOrder).toEqual([node.id, added.id]);
    const order = createCanvasHistoryPatch({ ...base, nodes: [node, added] }, { ...base, nodes: [added, stamped] });
    expect(order?.nodes?.changes).toHaveLength(0);
    expect(order?.nodes?.afterOrder).toEqual([added.id, node.id]);
});

test("撤销和恢复时重建相同主题对象不应占用历史，真正的主题变化要保留", () => {
    const same = { ...base, canvasAppearance: structuredClone(base.canvasAppearance) };
    expect(createCanvasHistoryPatch(base, same)).toBeNull();
    const changed = { ...base, canvasAppearance: canvasAppearanceForTheme("light") };
    expect(createCanvasHistoryPatch(base, changed)?.canvasAppearance?.after).toEqual(changed.canvasAppearance);
});
