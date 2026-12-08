import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantGenerationProposal } from "@/services/api/agent-assistant";
import type { AiConfig } from "@/stores/use-config-store";
import {
    DIRECTOR_STYLE_STARTERS,
    buildAnnotationReworkPrompt,
    buildVideoTimestampReworkPrompt,
    formatVideoTimestampLabel,
    resolveProposalLowResSampleAction,
} from "./canvas-assistant-director-actions";

function mockConfig(resolutions: string[], defaultResolution = "768p"): AiConfig {
    return {
        channels: [
            {
                id: "beeftv",
                name: "BeefTV",
                baseUrl: "https://api.example.com",
                apiKey: "",
                apiFormat: "openai",
                models: ["minimax-h3"],
                modelProfiles: [
                    {
                        model: "minimax-h3",
                        displayName: "MiniMax H3",
                        capability: "video",
                        capabilityConfig: {
                            version: 1,
                            video: {
                                resolutions,
                                defaultResolution,
                                operations: ["text_to_video", "image_to_video"],
                                defaultOperation: "image_to_video",
                                ratios: ["16:9"],
                                defaultRatio: "16:9",
                                duration: { selection: "values", values: [6], default: 6 },
                                generateAudio: { supported: true, default: true },
                                watermark: { supported: false, default: false },
                                draft: { supported: false, default: false },
                                returnLastFrame: { supported: false, default: false },
                                references: { promptMaxChars: 0, minImages: 0, maxImages: 2, maxImageBytes: 0, maxVideos: 0, maxVideoBytes: 0, maxVideoDurationSeconds: 0, maxAudios: 0, maxAudioBytes: 0, maxAudioDurationSeconds: 0 },
                            },
                        },
                    },
                ],
            },
        ],
    } as unknown as AiConfig;
}

test("exposes 5 curated director style starters", () => {
    assert.equal(DIRECTOR_STYLE_STARTERS.length, 5);
    for (const item of DIRECTOR_STYLE_STARTERS) {
        assert.ok(item.label.length > 2);
        assert.ok(item.draft.includes("导演风格模板库"));
    }
});

test("offers 480p sample action for multi-shot HD video proposals when model supports 480p", () => {
    const proposal: AssistantGenerationProposal = {
        proposalId: "prop-1",
        kind: "video",
        nodeIds: ["v1", "v2", "v3"],
        model: "minimax-h3",
        modelKey: "beeftv::minimax-h3",
        targets: [
            { nodeId: "v1", title: "镜 1 视频", kind: "video", modelKey: "beeftv::minimax-h3", prompt: "shot 1", parameters: { vQuality: "768p" }, referenceNodeIds: [] },
            { nodeId: "v2", title: "镜 2 视频", kind: "video", modelKey: "beeftv::minimax-h3", prompt: "shot 2", parameters: { vQuality: "768p" }, referenceNodeIds: [] },
        ],
    };
    const action = resolveProposalLowResSampleAction(proposal, mockConfig(["480p", "768p", "1080p"]));
    assert.ok(action);
    assert.equal(action.sampleResolution, "480p");
    assert.equal(action.nodeId, "v1");
    assert.equal(action.label, "先 480p 试样第 1 镜");
    assert.ok(action.prompt.includes("@[node:v1]"));
    assert.ok(action.prompt.includes("480p"));
});

test("omits 480p sample action when single-shot, already 480p, regenerate, or model lacks low tier", () => {
    const config = mockConfig(["480p", "768p"]);
    const base: AssistantGenerationProposal = {
        proposalId: "prop-2",
        kind: "video",
        nodeIds: ["v1", "v2"],
        model: "minimax-h3",
        modelKey: "beeftv::minimax-h3",
        targets: [
            { nodeId: "v1", title: "镜 1", kind: "video", modelKey: "beeftv::minimax-h3", prompt: "a", parameters: { vQuality: "768p" }, referenceNodeIds: [] },
            { nodeId: "v2", title: "镜 2", kind: "video", modelKey: "beeftv::minimax-h3", prompt: "b", parameters: { vQuality: "768p" }, referenceNodeIds: [] },
        ],
    };

    assert.equal(resolveProposalLowResSampleAction({ ...base, regenerate: true }, config), null);
    assert.equal(resolveProposalLowResSampleAction({ ...base, nodeIds: ["v1"], targets: base.targets?.slice(0, 1) }, config), null);
    assert.equal(
        resolveProposalLowResSampleAction(
            { ...base, targets: base.targets?.map((t) => ({ ...t, parameters: { vQuality: "480p" } })) },
            config,
        ),
        null,
    );
    assert.equal(resolveProposalLowResSampleAction(base, mockConfig(["768p", "1080p"])), null);

    // 分阶段提案：当前就绪批次仅含首帧图片，下游视频尚依赖空草稿，不应误弹视频试样按钮。
    const staged: AssistantGenerationProposal = {
        proposalId: "prop-staged",
        kind: "mixed",
        nodeIds: ["img-1", "img-2"],
        model: "minimax-h3",
        modelKey: "beeftv::minimax-h3",
        production: {
            targets: [
                { nodeId: "img-1", title: "镜 1 首帧", kind: "image", modelKey: "beeftv::seedream", prompt: "a", parameters: {}, referenceNodeIds: [] },
                { nodeId: "img-2", title: "镜 2 首帧", kind: "image", modelKey: "beeftv::seedream", prompt: "b", parameters: {}, referenceNodeIds: [] },
                { nodeId: "v1", title: "镜 1 视频", kind: "video", modelKey: "beeftv::minimax-h3", prompt: "a", parameters: { vQuality: "768p" }, referenceNodeIds: ["img-1"] },
                { nodeId: "v2", title: "镜 2 视频", kind: "video", modelKey: "beeftv::minimax-h3", prompt: "b", parameters: { vQuality: "768p" }, referenceNodeIds: ["img-2"] },
            ],
        },
    };
    assert.equal(resolveProposalLowResSampleAction(staged, config), null);

    // 若画布上已有节点被删，只剩不到 2 个现存视频节点时不应展示试样按钮。
    const liveNodes = [{ id: "v2", title: "镜 2" }] as unknown as import("@/types/canvas").CanvasNodeData[];
    assert.equal(resolveProposalLowResSampleAction(base, config, liveNodes), null);
});

test("builds readable annotation rework prompt referencing both source and annotated nodes without duplicating chip titles", () => {
    const prompt = buildAnnotationReworkPrompt({ id: "img-src" }, "img-ann");
    assert.ok(prompt.includes("@[node:img-src]"));
    assert.ok(prompt.includes("@[node:img-ann]"));
    assert.ok(!prompt.includes("（「"));
    const withInstruction = buildAnnotationReworkPrompt({ id: "img-src" }, "img-ann", "把杯子换成冰美式");
    assert.equal(withInstruction, `${prompt}把杯子换成冰美式`);
});

test("formats video timestamp and builds targeted rework prompt without duplicating chip titles", () => {
    assert.equal(formatVideoTimestampLabel(0), "00:00");
    assert.equal(formatVideoTimestampLabel(4.26), "00:04.3");
    assert.equal(formatVideoTimestampLabel(65), "01:05");
    const prompt = buildVideoTimestampReworkPrompt({ id: "vid-3" }, 3.4);
    assert.ok(prompt.includes("@[node:vid-3]"));
    assert.ok(prompt.includes("00:03.4"));
    assert.ok(prompt.includes("3400ms"));
    assert.ok(!prompt.includes("（「"));
    const withInstruction = buildVideoTimestampReworkPrompt({ id: "vid-3" }, 3.4, "转身速度放慢半拍");
    assert.equal(withInstruction, `${prompt}转身速度放慢半拍`);
});
