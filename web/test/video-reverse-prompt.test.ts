import { expect, test } from "bun:test";

import { defaultSmartEraseControlState } from "@/components/canvas/video-subtitle-erase-dialog";
import {
    groupToolbarToolsBySection,
    resolveVideoToolbarSections,
    VIDEO_PROCESSING_CLOUD_SECTION,
    VIDEO_PROCESSING_LOCAL_SECTION,
    type ToolbarTool,
} from "@/components/canvas/canvas-video-toolbar-tools";
import {
    buildDownstreamVideoNodesFromReversePrompt,
    buildReversePromptResultTitle,
    buildReverseTargetModelOptions,
    defaultReverseTargetModel,
    inferTargetDialectFamily,
    targetModelDialectHint,
} from "@/lib/canvas/video-reverse-prompt";
import { resolveConfiguredVideoReviewModel, resolveReversePromptModel } from "@/lib/media-review-model";
import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import { createModelChannel, defaultConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const sampleFactIR = {
    version: 1,
    mediaMeta: { durationSec: 28, analyzedSec: 28, hasAudio: true, ffmpegSceneCutsSec: [14.2] },
    styleDNA: {
        visualStyle: "电影级玄幻写实",
        colorPalette: "青灰冷调配金色符光",
        lighting: "逆光冷雾",
        cameraLanguage: "低角度推进",
        pacingProfile: "前慢后快",
    },
    entities: [
        {
            id: "char_1",
            role: "protagonist",
            apparentGender: "男",
            appearance: "黑发道士",
            costumeAndProps: "藏青道袍，手持木剑",
        },
    ],
    locations: [{ id: "loc_1", name: "古庙广场", details: "雾气缭绕的青石板地" }],
    audioFacts: {
        audioObservable: true,
        hasSpeech: true,
        speechLanguage: "zh",
        verbatimOrSummarySpeech: "妖孽休走",
        voiceProfile: "低沉坚定男声",
        sfx: ["剑鸣", "雷声"],
        bgm: "紧张古风打击乐",
    },
    shots: [
        {
            index: 1,
            startSec: 0,
            endSec: 14.2,
            locationId: "loc_1",
            shotSize: "中景",
            cameraMovement: "缓推",
            action: "道士拔剑迎敌",
        },
        {
            index: 2,
            startSec: 14.2,
            endSec: 28,
            locationId: "loc_1",
            shotSize: "特写",
            cameraMovement: "环绕",
            action: "挥剑斩出金色符咒光弧",
        },
    ],
    textOverlays: { hasHardSubtitles: false, hasWatermark: false },
};

const happywanCapability = defaultModelCapabilityConfig("newapi", "happywan");
happywanCapability.video!.operations = ["text_to_video", "image_to_video", "replace_element", "style_transfer"];
happywanCapability.video!.duration = { selection: "enum", values: [-1, 5, 10, 15], min: 5, max: 15, step: 1, default: 5 };
happywanCapability.video!.ratios = ["adaptive", "16:9", "9:16"];
happywanCapability.video!.defaultRatio = "16:9";

const workspaceConfig = {
    ...defaultConfig,
    videoModel: "beeftv::seedance-2.5",
    mediaReviewModel: "beeftv::qwen3.8-omni-flash",
    channels: [
        createModelChannel({
            id: "beeftv",
            pinned: true,
            models: [
                "wand-vega-vl-1.0-flash",
                "qwen3.8-omni-flash",
                "seedance-2.5",
                "seedance-2.0-mini-fast",
                "happywan",
            ],
            modelProfiles: [
                { model: "wand-vega-vl-1.0-flash", capability: "text", protocol: "chat-completion" },
                { model: "qwen3.8-omni-flash", capability: "text", protocol: "chat-completion" },
                { model: "seedance-2.5", capability: "video", protocol: "newapi" },
                { model: "seedance-2.0-mini-fast", capability: "video", protocol: "newapi" },
                { model: "happywan", capability: "video", protocol: "newapi", capabilityConfig: happywanCapability },
            ],
        }),
    ],
};

test("prefers healthy Omni review models over legacy degraded flash fallback and enforces configured video review model", () => {
    const chosen = resolveReversePromptModel(
        { ...workspaceConfig, textModel: "beeftv::deepseek-v4", mediaReviewModel: "" },
        "video",
        "fallback",
    );
    expect(chosen).toBe("beeftv::qwen3.8-omni-flash");
    expect(resolveConfiguredVideoReviewModel(workspaceConfig)).toBe("beeftv::qwen3.8-omni-flash");
    expect(resolveConfiguredVideoReviewModel({ ...workspaceConfig, mediaReviewModel: "" })).toBe("");
    expect(inferTargetDialectFamily("beeftv::happy-wan")).toBe("happywan");
});

test("watermark erase defaults to custom box + basic model while subtitle keeps auto", () => {
    const watermark = defaultSmartEraseControlState("watermark");
    expect(watermark.eraseType).toBe("watermark");
    expect(watermark.eraseMethod).toBe("custom");
    expect(watermark.watermarkModel).toBe("basic");

    const subtitle = defaultSmartEraseControlState("subtitle");
    expect(subtitle.eraseType).toBe("subtitle");
    expect(subtitle.eraseMethod).toBe("auto");
    expect(subtitle.subtitleModel).toBe("standard");
});

test("video processing toolbar groups local free tools separately from cloud AI tools", () => {
    const makeTool = (id: string, label: string): ToolbarTool => ({
        id,
        label,
        icon: null,
        group: "process",
        order: 1,
        onClick: () => {},
    });
    const sections = resolveVideoToolbarSections({
        containerWidth: 1200,
        registryToolbarTools: [
            makeTool("trimRegenerate", "剪辑"),
            makeTool("splitVideoShots", "镜头拆解"),
            makeTool("extractAudio", "提取音频"),
            makeTool("videoDubbing", "视频配音"),
            makeTool("watermarkErase", "视频去水印"),
        ],
        onExtractVideoFrames: () => {},
    });
    const grouped = groupToolbarToolsBySection(sections.videoProcessingTools);
    expect(grouped).not.toBeNull();
    expect(grouped?.map((entry) => entry.section)).toEqual([
        VIDEO_PROCESSING_LOCAL_SECTION,
        VIDEO_PROCESSING_CLOUD_SECTION,
    ]);
    expect(grouped?.[0]?.tools.map((tool) => tool.id)).toEqual(["trimRegenerate", "splitVideoShots", "extractAudio"]);
    expect(grouped?.[1]?.tools.map((tool) => tool.id)).toEqual(["videoDubbing", "watermarkErase"]);
});

test("builds target model options and compiles downstream video nodes for multi-part and HappyWan replace_element", () => {
    const options = buildReverseTargetModelOptions(workspaceConfig);
    expect(options.some((opt) => opt.value === "beeftv::seedance-2.5" && opt.configured)).toBe(true);
    expect(options.some((opt) => opt.dialectFamily === "kling-3.0" && !opt.configured)).toBe(true);
    expect(defaultReverseTargetModel(workspaceConfig)).toBe("beeftv::seedance-2.5");
    expect(targetModelDialectHint("seedance-2.0")).toContain("自动拆为 Part 1 / Part 2");
    expect(buildReversePromptResultTitle("测试原片", "video_prompt", "beeftv::seedance-2.5")).toBe(
        "测试原片 · 视频提示词 (seedance-2.5)",
    );

    const multiPartTextNode: CanvasNodeData = {
        id: "text-reverse-1",
        type: CanvasNodeType.Text,
        title: "测试原片 · 视频提示词",
        position: { x: 100, y: 200 },
        width: 460,
        height: 440,
        metadata: {
            content: "Part 1 + Part 2",
            videoReversePrompt: {
                sourceNodeId: "source-video-1",
                factIR: sampleFactIR,
                outputMode: "video_prompt",
                targetModel: "beeftv::seedance-2.0-mini-fast",
                targetFamily: "seedance-2.0",
                includeNegative: true,
                includeAudio: true,
                separateLocks: true,
                compiled: {
                    outputMode: "video_prompt",
                    targetFamily: "seedance-2.0",
                    maxClipSec: 15,
                    partCount: 2,
                    text: "combined",
                    parts: [
                        { partIndex: 1, startSec: 0, endSec: 14.2, prompt: "第一段连贯画面提示词" },
                        { partIndex: 2, startSec: 14.2, endSec: 28, prompt: "第二段连贯画面提示词" },
                    ],
                },
            },
        },
    };
    const multiResult = buildDownstreamVideoNodesFromReversePrompt(multiPartTextNode, workspaceConfig);
    expect(multiResult?.nodes).toHaveLength(2);
    expect(multiResult?.nodes[0]?.metadata?.model).toBe("beeftv::seedance-2.0-mini-fast");
    expect(multiResult?.nodes[0]?.metadata?.prompt).toBe("第一段连贯画面提示词");
    expect(multiResult?.nodes[1]?.metadata?.prompt).toBe("第二段连贯画面提示词");
    expect(multiResult?.connections).toHaveLength(2);

    const happywanTextNode: CanvasNodeData = {
        ...multiPartTextNode,
        metadata: {
            content: "将 @视频1 中的主角完整替换为穿道袍的橘猫武士",
            videoReversePrompt: {
                sourceNodeId: "source-video-1",
                factIR: sampleFactIR,
                outputMode: "video_prompt",
                targetModel: "beeftv::happywan",
                targetFamily: "happywan",
                includeNegative: true,
                includeAudio: true,
                separateLocks: true,
                compiled: {
                    outputMode: "video_prompt",
                    targetFamily: "happywan",
                    maxClipSec: 15,
                    partCount: 1,
                    text: "将 @视频1 中的主角完整替换为穿道袍的橘猫武士",
                    parts: [{ partIndex: 1, startSec: 0, endSec: 14.2, prompt: "将 @视频1 中的主角完整替换为穿道袍的橘猫武士" }],
                },
            },
        },
    };
    const sourceVideoNode: CanvasNodeData = {
        id: "source-video-1",
        type: CanvasNodeType.Video,
        title: "原视频",
        position: { x: 0, y: 0 },
        width: 320,
        height: 200,
        metadata: { storageKey: "resource:src-1" },
    };
    const happywanResult = buildDownstreamVideoNodesFromReversePrompt(happywanTextNode, workspaceConfig, [sourceVideoNode, happywanTextNode]);
    expect(happywanResult?.nodes).toHaveLength(1);
    expect(happywanResult?.nodes[0]?.metadata?.videoEditOperation).toBe("replace_element");
    expect(happywanResult?.nodes[0]?.metadata?.seconds).toBe("-1");
    expect(happywanResult?.connections.map((edge) => edge.fromNodeId)).toEqual(["text-reverse-1", "source-video-1"]);

    // When source video was deleted or outputMode is frame_and_video, do not emit dangling source edge or replace_element op
    const deletedSourceResult = buildDownstreamVideoNodesFromReversePrompt(happywanTextNode, workspaceConfig, [happywanTextNode]);
    expect(deletedSourceResult?.nodes[0]?.metadata?.videoEditOperation).toBeUndefined();
    expect(deletedSourceResult?.connections.map((edge) => edge.fromNodeId)).toEqual(["text-reverse-1"]);

    const frameModeResult = buildDownstreamVideoNodesFromReversePrompt(
        {
            ...happywanTextNode,
            metadata: {
                ...happywanTextNode.metadata,
                videoReversePrompt: { ...happywanTextNode.metadata!.videoReversePrompt!, outputMode: "frame_and_video" },
            },
        },
        workspaceConfig,
        [sourceVideoNode, happywanTextNode],
    );
    expect(frameModeResult?.nodes[0]?.metadata?.videoEditOperation).toBeUndefined();
});
