import { expect, test } from "bun:test";

import "../src/lib/canvas/node-registry/definitions/index";
import { buildNodeGenerationContext, inspectNodeGenerationMentions } from "../src/components/canvas/canvas-node-generation";
import { attachStoryboardConnections, createCanvasNode, createStoryboardRow } from "../src/lib/canvas/canvas-project-domain";
import { canvasReferenceIssues } from "../src/lib/canvas/canvas-reference-issues";
import { buildCanvasResourceReferences } from "../src/lib/canvas/canvas-resource-references";
import { syncBoundStoryboardTargetsForRows } from "../src/lib/canvas/canvas-storyboard-materializer";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type StoryboardRow } from "../src/types/canvas";

function imageNode(id: string, title: string): CanvasNodeData {
    return {
        ...createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { content: `data:image/png;base64,${id}`, status: "success" }),
        id,
        title,
    };
}

function audioNode(id: string, title: string): CanvasNodeData {
    return {
        ...createCanvasNode(CanvasNodeType.Audio, { x: 0, y: 0 }, { content: `https://example.com/${id}.mp3`, status: "success" }),
        id,
        title,
    };
}

function scriptNodeWithRows(rows: StoryboardRow[], referenceNodeIds: string[] = []): CanvasNodeData {
    return {
        ...createCanvasNode(CanvasNodeType.Script, { x: 400, y: 0 }, {
            storyboard: {
                rows,
                visibleColumns: ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
                referenceNodeIds,
            },
        }),
        id: "script-1",
        title: "分镜脚本",
    };
}

test("dragging a video node out of a storyboard row connects bound assets so prompt mentions resolve cleanly", () => {
    const sameFrame = imageNode("n-sameframe", "同框图");
    const dog = imageNode("n-dog", "金毛犬主图");
    const cat = imageNode("n-cat", "猫咪主图");
    const row = createStoryboardRow(1, {
        id: "row-1",
        videoMotionPrompt: "【STYLE LOCK】@[node:n-dog] 森森、@[node:n-cat] 静静",
        assetBindings: [
            { nodeId: sameFrame.id, role: "environment", priority: 90 },
            { nodeId: dog.id, role: "environment", priority: 90 },
            { nodeId: cat.id, role: "environment", priority: 90 },
        ],
    });
    const script = scriptNodeWithRows([row]);
    const video: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Video, { x: 1000, y: 0 }, { status: "idle" }),
        id: "video-1",
    };

    const attached = attachStoryboardConnections(
        [sameFrame, dog, cat, script, video],
        [],
        [{ id: "conn-row-video", fromNodeId: script.id, toNodeId: video.id, fromHandleId: `row:${row.id}` }],
    );

    const attachedVideo = attached.nodes.find((node) => node.id === video.id)!;
    const attachedScript = attached.nodes.find((node) => node.id === script.id)!;
    const prompt = attachedVideo.metadata?.composerContent ?? "";

    expect(attachedVideo.title).toBe("镜头 1 · 视频");
    expect(attachedScript.metadata?.storyboard?.rows[0].videoNodeId).toBe(video.id);
    expect(prompt).toBe("参考资产：@[node:n-sameframe] @[node:n-dog] @[node:n-cat]\n【STYLE LOCK】@[node:n-dog] 森森、@[node:n-cat] 静静");

    const outputEdge = attached.connections.find((edge) => edge.fromNodeId === script.id && edge.toNodeId === video.id);
    expect(outputEdge?.relation).toBe("storyboard-output");
    expect(outputEdge?.storyboardRowId).toBe(row.id);

    const assetEdges = attached.connections.filter((edge) => edge.toNodeId === video.id && edge.relation === "storyboard-asset-reference");
    expect(assetEdges.map((edge) => edge.fromNodeId)).toEqual([sameFrame.id, dog.id, cat.id]);

    const mentions = inspectNodeGenerationMentions(video.id, attached.nodes, attached.connections, prompt, []);
    expect(mentions.unresolved).toEqual([]);
    const references = buildCanvasResourceReferences(attached.nodes, attached.connections, video.id);
    expect(canvasReferenceIssues(mentions.unresolved, references, attached.nodes)).toEqual([]);

    const generationContext = buildNodeGenerationContext(video.id, attached.nodes, attached.connections, prompt, [], true, { preserveMediaBindings: true });
    expect(generationContext.referenceImages.map((image) => image.id)).toEqual([sameFrame.id, dog.id, cat.id]);
});

test("dragging an image node out of a storyboard row populates image prompt and excludes audio/video assets", () => {
    const hero = imageNode("n-hero", "主角图");
    const bgm = audioNode("n-bgm", "背景音乐");
    const row = createStoryboardRow(2, {
        id: "row-2",
        imageGenerationPrompt: "清晨灶房，@[node:n-hero] 站在门边",
        assetBindings: [
            { nodeId: hero.id, role: "character", priority: 100 },
            { nodeId: bgm.id, role: "audio", priority: 70 },
        ],
    });
    const script = scriptNodeWithRows([row]);
    const shotImage: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Image, { x: 1000, y: 0 }, { status: "idle" }),
        id: "img-shot-2",
    };

    const attached = attachStoryboardConnections(
        [hero, bgm, script, shotImage],
        [],
        [{ id: "conn-row-img", fromNodeId: script.id, toNodeId: shotImage.id, fromHandleId: `row:${row.id}` }],
    );

    const updatedImage = attached.nodes.find((node) => node.id === shotImage.id)!;
    const prompt = updatedImage.metadata?.composerContent ?? "";
    expect(updatedImage.title).toBe("镜头 2 · 分镜图");
    expect(prompt).toBe("参考资产：@[node:n-hero]\n清晨灶房，@[node:n-hero] 站在门边");
    expect(attached.connections.filter((edge) => edge.toNodeId === shotImage.id && edge.relation === "storyboard-asset-reference").map((edge) => edge.fromNodeId)).toEqual([hero.id]);
    expect(inspectNodeGenerationMentions(shotImage.id, attached.nodes, attached.connections, prompt, []).unresolved).toEqual([]);
});

test("attaching a storyboard row respects assets connected via row input handle and preserves committed prompt", () => {
    const prop = imageNode("n-prop", "竹篮");
    const row = createStoryboardRow(1, {
        id: "row-1",
        videoMotionPrompt: "叼起竹篮离开",
        assetBindings: [],
    });
    const script = scriptNodeWithRows([row]);
    const committedVideo: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Video, { x: 1000, y: 0 }, {
            content: "https://example.com/old.mp4",
            prompt: "上一版已生成提示词",
            status: "success",
        }),
        id: "video-existing",
    };
    const existingConnections: CanvasConnection[] = [
        { id: "conn-prop-row", fromNodeId: prop.id, toNodeId: script.id, toHandleId: `row:${row.id}` },
    ];

    const attached = attachStoryboardConnections(
        [prop, script, committedVideo],
        existingConnections,
        [{ id: "conn-row-video", fromNodeId: script.id, toNodeId: committedVideo.id, fromHandleId: `row:${row.id}` }],
    );

    const updatedVideo = attached.nodes.find((node) => node.id === committedVideo.id)!;
    expect(updatedVideo.metadata?.prompt).toBe("上一版已生成提示词");
    expect(updatedVideo.metadata?.composerContent).toBe("参考资产：@[node:n-prop]\n叼起竹篮离开");
    expect(attached.connections.some((edge) => edge.fromNodeId === prop.id && edge.toNodeId === committedVideo.id && edge.relation === "storyboard-asset-reference")).toBe(true);
    expect(inspectNodeGenerationMentions(committedVideo.id, attached.nodes, attached.connections, updatedVideo.metadata?.composerContent ?? "", []).unresolved).toEqual([]);
});

test("updating storyboard assetBindings syncs bound video connections and prompt while preserving manual edits and manual edges", () => {
    const a1 = imageNode("n-a1", "参考一");
    const a2 = imageNode("n-a2", "参考二");
    const manual = imageNode("n-manual", "手动补充图");
    const initialRow = createStoryboardRow(1, {
        id: "row-1",
        videoMotionPrompt: "原始动作",
        assetBindings: [{ nodeId: a1.id, role: "environment", priority: 90 }],
    });
    const script = scriptNodeWithRows([initialRow]);
    const video: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Video, { x: 1000, y: 0 }, { status: "idle" }),
        id: "video-1",
    };
    const manualEdge: CanvasConnection = { id: "conn-manual", fromNodeId: manual.id, toNodeId: video.id };

    const attached = attachStoryboardConnections(
        [a1, a2, manual, script, video],
        [manualEdge],
        [{ id: "conn-row-video", fromNodeId: script.id, toNodeId: video.id, fromHandleId: `row:${initialRow.id}` }],
    );

    // 1. Add a2 via assetBindings update -> adds edge + updates composerContent cleanly
    const scriptAfterAttach = attached.nodes.find((node) => node.id === script.id)!;
    const rowsBeforeAdd = scriptAfterAttach.metadata!.storyboard!.rows;
    const rowsAfterAdd = rowsBeforeAdd.map((row) => ({
        ...row,
        assetBindings: [...(row.assetBindings || []), { nodeId: a2.id, role: "environment" as const, priority: 90 }],
    }));
    const afterAdd = syncBoundStoryboardTargetsForRows(scriptAfterAttach, rowsBeforeAdd, rowsAfterAdd, attached.nodes, attached.connections);
    const videoAfterAdd = afterAdd.nodes.find((node) => node.id === video.id)!;

    expect(videoAfterAdd.metadata?.composerContent).toBe("参考资产：@[node:n-a1] @[node:n-a2] @[node:n-manual]\n原始动作");
    expect(afterAdd.connections.some((edge) => edge.fromNodeId === a2.id && edge.toNodeId === video.id && edge.relation === "storyboard-asset-reference")).toBe(true);
    expect(afterAdd.connections.some((edge) => edge.id === manualEdge.id)).toBe(true);
    expect(inspectNodeGenerationMentions(video.id, afterAdd.nodes, afterAdd.connections, videoAfterAdd.metadata?.composerContent ?? "", []).unresolved).toEqual([]);

    // 2. User manually edits body text on video node, then removes a1 from storyboard assetBindings
    const manuallyEditedNodes = afterAdd.nodes.map((node) => node.id === video.id
        ? { ...node, metadata: { ...node.metadata, composerContent: "参考资产：@[node:n-a1] @[node:n-a2] @[node:n-manual]\n用户手改的运镜细节" } }
        : node);
    const scriptBeforeRemove = manuallyEditedNodes.find((node) => node.id === script.id)!;
    const rowsBeforeRemove = scriptBeforeRemove.metadata!.storyboard!.rows;
    const rowsAfterRemove = rowsBeforeRemove.map((row) => ({
        ...row,
        assetBindings: (row.assetBindings || []).filter((binding) => binding.nodeId !== a1.id),
    }));
    const afterRemove = syncBoundStoryboardTargetsForRows(scriptBeforeRemove, rowsBeforeRemove, rowsAfterRemove, manuallyEditedNodes, afterAdd.connections);
    const videoAfterRemove = afterRemove.nodes.find((node) => node.id === video.id)!;

    expect(videoAfterRemove.metadata?.composerContent).toBe("参考资产：@[node:n-a2] @[node:n-manual]\n用户手改的运镜细节");
    expect(afterRemove.connections.some((edge) => edge.fromNodeId === a1.id && edge.toNodeId === video.id)).toBe(false);
    expect(afterRemove.connections.some((edge) => edge.fromNodeId === a2.id && edge.toNodeId === video.id)).toBe(true);
    expect(afterRemove.connections.some((edge) => edge.id === manualEdge.id)).toBe(true);
    expect(inspectNodeGenerationMentions(video.id, afterRemove.nodes, afterRemove.connections, videoAfterRemove.metadata?.composerContent ?? "", []).unresolved).toEqual([]);
});

test("dragging an asset node into a storyboard row left handle syncs its already-bound video node", () => {
    const a1 = imageNode("n-a1", "首张参考");
    const a2 = imageNode("n-a2", "拖入参考");
    const row = createStoryboardRow(1, {
        id: "row-1",
        videoMotionPrompt: "慢推镜头",
        assetBindings: [{ nodeId: a1.id, role: "environment", priority: 90 }],
    });
    const script = scriptNodeWithRows([row]);
    const video: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Video, { x: 1000, y: 0 }, { status: "idle" }),
        id: "video-1",
    };

    const initial = attachStoryboardConnections(
        [a1, a2, script, video],
        [],
        [{ id: "conn-row-video", fromNodeId: script.id, toNodeId: video.id, fromHandleId: `row:${row.id}` }],
    );

    const afterDropAsset = attachStoryboardConnections(
        initial.nodes,
        initial.connections,
        [{ id: "conn-a2-row", fromNodeId: a2.id, toNodeId: script.id, toHandleId: `row:${row.id}` }],
    );

    const updatedScript = afterDropAsset.nodes.find((node) => node.id === script.id)!;
    const updatedVideo = afterDropAsset.nodes.find((node) => node.id === video.id)!;
    expect(updatedScript.metadata?.storyboard?.rows[0].assetBindings?.map((binding) => binding.nodeId)).toEqual([a1.id, a2.id]);
    expect(afterDropAsset.connections.some((edge) => edge.fromNodeId === a2.id && edge.toNodeId === video.id && edge.relation === "storyboard-asset-reference")).toBe(true);
    expect(updatedVideo.metadata?.composerContent).toBe("参考资产：@[node:n-a1] @[node:n-a2]\n慢推镜头");
    expect(inspectNodeGenerationMentions(video.id, afterDropAsset.nodes, afterDropAsset.connections, updatedVideo.metadata?.composerContent ?? "", []).unresolved).toEqual([]);

    // Removing the left-handle-dropped asset from assetBindings also removes the row input edge and downstream reference.
    const rowsBeforeRemove = updatedScript.metadata!.storyboard!.rows;
    const rowsAfterRemove = rowsBeforeRemove.map((item) => ({
        ...item,
        assetBindings: (item.assetBindings || []).filter((binding) => binding.nodeId !== a2.id),
    }));
    const afterRemove = syncBoundStoryboardTargetsForRows(updatedScript, rowsBeforeRemove, rowsAfterRemove, afterDropAsset.nodes, afterDropAsset.connections);
    const videoAfterRemove = afterRemove.nodes.find((node) => node.id === video.id)!;

    expect(afterRemove.connections.some((edge) => edge.fromNodeId === a2.id && edge.toNodeId === script.id && edge.toHandleId === `row:${row.id}`)).toBe(false);
    expect(afterRemove.connections.some((edge) => edge.fromNodeId === a2.id && edge.toNodeId === video.id)).toBe(false);
    expect(videoAfterRemove.metadata?.composerContent).toBe("参考资产：@[node:n-a1]\n慢推镜头");
    expect(inspectNodeGenerationMentions(video.id, afterRemove.nodes, afterRemove.connections, videoAfterRemove.metadata?.composerContent ?? "", []).unresolved).toEqual([]);
});

test("removing a storyboard assetBinding cleans prompt mentions even after manual extra edge or custom prompt rewrite", () => {
    const a1 = imageNode("n-a1", "参考一");
    const a2 = imageNode("n-a2", "参考二");
    const m1 = imageNode("n-m1", "手动直连图");
    const row = createStoryboardRow(1, {
        id: "row-1",
        videoMotionPrompt: "原始动作",
        assetBindings: [
            { nodeId: a1.id, role: "environment", priority: 90 },
            { nodeId: a2.id, role: "environment", priority: 90 },
        ],
    });
    const script = scriptNodeWithRows([row]);
    const video: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Video, { x: 1000, y: 0 }, { status: "idle" }),
        id: "video-1",
    };

    const attached = attachStoryboardConnections(
        [a1, a2, m1, script, video],
        [],
        [{ id: "conn-row-video", fromNodeId: script.id, toNodeId: video.id, fromHandleId: `row:${row.id}` }],
    );
    // Simulate manually connecting m1 directly to video-1 without editing video-1's composerContent.
    const withManualEdge = attachStoryboardConnections(
        attached.nodes,
        attached.connections,
        [{ id: "conn-m1-video", fromNodeId: m1.id, toNodeId: video.id }],
    );

    const scriptBeforeUnbind = withManualEdge.nodes.find((node) => node.id === script.id)!;
    const prevRows = scriptBeforeUnbind.metadata!.storyboard!.rows;
    const nextRows = prevRows.map((item) => ({
        ...item,
        assetBindings: (item.assetBindings || []).filter((binding) => binding.nodeId !== a1.id),
    }));
    const afterUnbind = syncBoundStoryboardTargetsForRows(scriptBeforeUnbind, prevRows, nextRows, withManualEdge.nodes, withManualEdge.connections);
    const videoAfterUnbind = afterUnbind.nodes.find((node) => node.id === video.id)!;

    expect(afterUnbind.connections.some((edge) => edge.fromNodeId === a1.id && edge.toNodeId === video.id)).toBe(false);
    expect(afterUnbind.connections.some((edge) => edge.fromNodeId === m1.id && edge.toNodeId === video.id)).toBe(true);
    expect(videoAfterUnbind.metadata?.composerContent).toBe("参考资产：@[node:n-a2] @[node:n-m1]\n原始动作");
    expect(inspectNodeGenerationMentions(video.id, afterUnbind.nodes, afterUnbind.connections, videoAfterUnbind.metadata?.composerContent ?? "", []).unresolved).toEqual([]);

    // Custom prompt without leading 参考资产：header also strips removed binding's token cleanly.
    const customNodes = afterUnbind.nodes.map((node) => node.id === video.id
        ? { ...node, metadata: { ...node.metadata, composerContent: "自定义运镜，突出 @[node:n-a2] 和 @[node:n-m1]" } }
        : node);
    const scriptBeforeSecondUnbind = customNodes.find((node) => node.id === script.id)!;
    const rowsBeforeSecondUnbind = scriptBeforeSecondUnbind.metadata!.storyboard!.rows;
    const rowsAfterSecondUnbind = rowsBeforeSecondUnbind.map((item) => ({ ...item, assetBindings: [] }));
    const afterSecondUnbind = syncBoundStoryboardTargetsForRows(scriptBeforeSecondUnbind, rowsBeforeSecondUnbind, rowsAfterSecondUnbind, customNodes, afterUnbind.connections);
    const videoAfterSecondUnbind = afterSecondUnbind.nodes.find((node) => node.id === video.id)!;

    expect(afterSecondUnbind.connections.some((edge) => edge.fromNodeId === a2.id && edge.toNodeId === video.id)).toBe(false);
    expect(videoAfterSecondUnbind.metadata?.composerContent).not.toContain("@[node:n-a2]");
    expect(videoAfterSecondUnbind.metadata?.composerContent).toContain("@[node:n-m1]");
    expect(inspectNodeGenerationMentions(video.id, afterSecondUnbind.nodes, afterSecondUnbind.connections, videoAfterSecondUnbind.metadata?.composerContent ?? "", []).unresolved).toEqual([]);
});

test("removing a left-handle-dropped asset before creating a video prevents it from resurrecting", () => {
    const a1 = imageNode("n-a1", "拖入又删掉的图");
    const row = createStoryboardRow(1, { id: "row-1", videoMotionPrompt: "镜头一", assetBindings: [] });
    const script = scriptNodeWithRows([row]);

    const afterDrop = attachStoryboardConnections(
        [a1, script],
        [],
        [{ id: "conn-a1-row", fromNodeId: a1.id, toNodeId: script.id, toHandleId: `row:${row.id}` }],
    );
    const scriptAfterDrop = afterDrop.nodes.find((node) => node.id === script.id)!;
    const prevRows = scriptAfterDrop.metadata!.storyboard!.rows;
    const nextRows = prevRows.map((item) => ({ ...item, assetBindings: [] }));
    const afterRemove = syncBoundStoryboardTargetsForRows(scriptAfterDrop, prevRows, nextRows, afterDrop.nodes, afterDrop.connections);

    expect(afterRemove.connections.some((edge) => edge.fromNodeId === a1.id && edge.toNodeId === script.id)).toBe(false);

    const video: CanvasNodeData = { ...createCanvasNode(CanvasNodeType.Video, { x: 1000, y: 0 }, { status: "idle" }), id: "video-later" };
    const afterCreateVideo = attachStoryboardConnections(
        [...afterRemove.nodes, video],
        afterRemove.connections,
        [{ id: "conn-row-video", fromNodeId: script.id, toNodeId: video.id, fromHandleId: `row:${row.id}` }],
    );
    const createdVideo = afterCreateVideo.nodes.find((node) => node.id === video.id)!;
    expect(createdVideo.metadata?.composerContent).toBe("镜头一");
    expect(afterCreateVideo.connections.some((edge) => edge.fromNodeId === a1.id && edge.toNodeId === video.id)).toBe(false);
});
