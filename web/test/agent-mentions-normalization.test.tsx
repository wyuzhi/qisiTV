import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { splitMentionText } from "@/components/canvas/canvas-mention-editable-dom";
import { normalizeGenerationNodeMentionTokens, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { buildCanvasAgentMentionReferences, collectAssistantSelectedNodeIds, referencedNodeIdsInPrompt, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { assistantOrderTargetLines, assistantProductionProposalParts, formatAssistantMentionText } from "@/pages/canvas/canvas-assistant-copy";
import { CanvasAssistantUserMessage } from "@/pages/canvas/canvas-assistant-turn";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

describe("Bug 5: Agent mode @[node:...] mention parsing, boundary normalization, extraction, and readable rendering", () => {
    const sampleNodes: CanvasNodeData[] = [
        {
            id: "node-hero-1",
            type: CanvasNodeType.Image,
            title: "主角定妆图",
            position: { x: 0, y: 0 },
            width: 320,
            height: 220,
            metadata: { content: "https://example.com/hero.png" },
        },
        {
            id: "node-scene-2",
            type: CanvasNodeType.Image,
            title: "雨夜码头",
            position: { x: 360, y: 0 },
            width: 320,
            height: 220,
            metadata: { content: "https://example.com/scene.png" },
        },
    ];

    test("splitMentionText parses self-delimiting @[node:...], @[asset:...], @[external:...] tokens immediately followed by CJK", () => {
        const references: CanvasResourceReference[] = [
            ...buildCanvasAgentMentionReferences(sampleNodes),
            {
                id: "asset:asset-1",
                nodeId: "",
                assetId: "asset-1",
                kind: "image",
                label: "雨夜参考",
                title: "雨夜参考",
                active: true,
                mentionToken: "@[asset:asset-1]",
            },
            {
                id: "external:ext-1",
                nodeId: "",
                externalAssetId: "ext-1",
                kind: "image",
                label: "云端剧照",
                title: "云端剧照",
                active: true,
                mentionToken: "@[external:ext-1]",
            },
        ];

        const parts = splitMentionText("把@[node:node-hero-1]做视频并结合@[asset:asset-1]和@[external:ext-1]风格", references);
        expect(parts.map((part) => (part.type === "mention" ? `M:${part.token}` : `T:${part.text}`))).toEqual([
            "T:把",
            "M:@[node:node-hero-1]",
            "T:做视频并结合",
            "M:@[asset:asset-1]",
            "T:和",
            "M:@[external:ext-1]",
            "T:风格",
        ]);
    });

    test("normalizeGenerationNodeMentionTokens inserts a space only when the following char would break numbered mention boundary", () => {
        const inputs: NodeGenerationInput[] = [
            { nodeId: "node-hero-1", type: "image", title: "主角定妆图" },
            { nodeId: "node-scene-2", type: "image", title: "雨夜码头" },
        ];
        expect(normalizeGenerationNodeMentionTokens("@[node:node-hero-1]做视频", inputs)).toBe("@图片1 做视频");
        expect(normalizeGenerationNodeMentionTokens("@[node:node-hero-1] 做视频", inputs)).toBe("@图片1 做视频");
        expect(normalizeGenerationNodeMentionTokens("@[node:node-hero-1]，站在@[node:node-scene-2]甲板上", inputs)).toBe("@图片1，站在@图片2 甲板上");
        expect(normalizeGenerationNodeMentionTokens("@[node:node-hero-1]", inputs)).toBe("@图片1");
    });

    test("referencedNodeIdsInPrompt and collectAssistantSelectedNodeIds filter stale/foreign nodes and skip brand-new canvases", () => {
        expect(referencedNodeIdsInPrompt("请把 @[node:node-hero-1]做视频，参考@[node:node-scene-2]，再检查 @[node:node-hero-1]")).toEqual([
            "node-hero-1",
            "node-scene-2",
        ]);
        // Keeps current-canvas mentions and merges with attachedIds, dropping deleted or foreign-canvas IDs.
        expect(
            collectAssistantSelectedNodeIds(
                ["node-hero-1"],
                "用@[node:node-hero-1]和@[node:node-scene-2]，忽略@[node:deleted-node]与@[node:other-canvas-node]",
                "canvas-1",
                sampleNodes,
            ),
        ).toEqual(["node-hero-1", "node-scene-2"]);
        // Brand-new canvas (no canvasId yet) never attaches raw mentioned node IDs.
        expect(
            collectAssistantSelectedNodeIds([], "用@[node:node-hero-1]做视频", "", sampleNodes),
        ).toEqual([]);
        expect(
            collectAssistantSelectedNodeIds([], "用@[node:node-hero-1]做视频", undefined, sampleNodes),
        ).toEqual([]);
        // While streaming, returns empty selectedNodeIds.
        expect(
            collectAssistantSelectedNodeIds(["node-hero-1"], "用@[node:node-scene-2]", "canvas-1", sampleNodes, true),
        ).toEqual([]);
    });

    test("formatAssistantMentionText, CanvasAssistantUserMessage, and proposal target lines show readable labels instead of raw tokens", () => {
        const references = buildCanvasAgentMentionReferences(sampleNodes);
        const formatted = formatAssistantMentionText("用@[node:node-hero-1]做视频，结合@[node:missing-id]与@[asset:unknown-asset]", {
            nodes: sampleNodes,
            references,
        });
        expect(formatted).toBe("用@主角定妆图 做视频，结合@画布节点 与@素材");
        expect(formatted).not.toContain("@[node:");
        expect(formatted).not.toContain("@[asset:");

        const userHtml = renderToStaticMarkup(
            <CanvasAssistantUserMessage text="请把@[node:node-hero-1]和@[node:node-scene-2]合成视频" selectedCount={2} nodes={sampleNodes} references={references} />,
        );
        expect(userHtml).toContain("@主角定妆图");
        expect(userHtml).toContain("@雨夜码头");
        expect(userHtml).not.toContain("@[node:node-hero-1]");
        expect(userHtml).not.toContain("@[node:node-scene-2]");

        const orderLines = assistantOrderTargetLines(
            {
                proposalId: "p-order-1",
                kind: "video",
                model: "video-model",
                modelKey: "beeftv::video-model",
                nodeIds: ["vid-1"],
                targets: [
                    {
                        nodeId: "vid-1",
                        title: "镜头 1 视频",
                        kind: "video",
                        model: "video-model",
                        prompt: "@[node:node-hero-1]走向@[node:node-scene-2]甲板",
                        referenceNodeIds: ["node-hero-1", "node-scene-2"],
                    },
                ],
            },
            true,
            undefined,
            sampleNodes,
        );
        expect(orderLines[0]).toContain("参考：主角定妆图、雨夜码头");
        expect(orderLines[0]).toContain("提示词：@主角定妆图 走向@雨夜码头 甲板");
        expect(orderLines[0]).not.toContain("@[node:");

        const productionParts = assistantProductionProposalParts(
            {
                proposalId: "p-prod-1",
                kind: "video",
                model: "video-model",
                nodeIds: ["vid-1"],
                production: {
                    targets: [
                        {
                            nodeId: "vid-1",
                            title: "镜头 1 视频",
                            kind: "video",
                            prompt: "以@[node:node-hero-1]作为首帧开场",
                            referenceNodeIds: ["node-hero-1"],
                        },
                    ],
                },
            },
            true,
            undefined,
            sampleNodes,
        );
        expect(productionParts?.targetLines[0]).toContain("@主角定妆图 作为首帧开场");
        expect(productionParts?.targetLines[0]).not.toContain("@[node:");
    });
});
