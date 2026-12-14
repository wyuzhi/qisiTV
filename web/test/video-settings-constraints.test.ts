import { expect, test } from "bun:test";
import { buildCanvasGenerationRequirements, buildGenerationConfig, canvasVideoOperationPreference, videoModelSelectionPatch } from "../src/lib/canvas/canvas-generation-config";
import { resolveCanvasVideoSettingsConstraints, videoSettingsConstraints } from "../src/lib/video-settings-constraints";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "../src/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import { h3AspectConfig, h3Models, h3StyleModels } from "./fixtures/h3-aspect-config";

test("H3 base ordinary references retain an independent ratio", () => {
    const config = h3AspectConfig("minimax-h3");
    // preferReferenceMode: true treats untagged 1-image input as reference_to_video (editable ratio)
    expect(videoSettingsConstraints(config, { imageCount: 1 })).toEqual({});
    expect(videoSettingsConstraints(config, { imageCount: 1 }, { videoEditOperation: "reference_to_video" })).toEqual({});
    expect(videoSettingsConstraints(config, { imageCount: 1, videoCount: 1 })).toEqual({});
    expect(videoSettingsConstraints(config, { imageCount: 1, audioCount: 2 })).toEqual({});
    // Explicit frame role or explicit image_to_video locks ratio to the keyframe
    expect(videoSettingsConstraints(config, { imageCount: 1 }, { videoStartFrameNodeId: "frame" }).ratioLabel).toBe("随首帧图片");
    expect(videoSettingsConstraints(config, { imageCount: 1 }, { videoEditOperation: "image_to_video" }).ratioLabel).toBe("随首帧图片");
});

test("Max and Turbo treat ordinary image inputs as keyframes", () => {
    for (const model of h3Models.slice(1)) expect(videoSettingsConstraints(h3AspectConfig(model), { imageCount: 1 }).ratioLabel).toBe("随首帧图片");
});

test("same-name models on custom endpoints without declared controls keep their own protocol controls", () => {
    for (const model of h3Models) expect(videoSettingsConstraints(h3AspectConfig(model, "https://custom.example.com"), { imageCount: 1 })).toEqual({});
});

test("switching to Seedance preserves its existing settings constraints", () => {
    const base = h3AspectConfig();
    const h3Video = base.channels[0]!.modelProfiles![0]!.capabilityConfig!.video!;
    const channel = {
        ...base.channels[0]!,
        models: [...base.channels[0]!.models, "seedance-2.5"],
        modelProfiles: [
            ...(base.channels[0]!.modelProfiles || []),
            {
                model: "seedance-2.5",
                capability: "video" as const,
                protocol: "newapi" as const,
                capabilityConfig: { version: 1, video: { ...h3Video, controls: undefined, preferReferenceMode: false, taskTypeConstraints: true } },
                videoCapabilitiesVersion: "fixture-v1",
            },
        ],
    };
    const config = { ...base, channels: [channel], model: "beeftv::seedance-2.5" };
    expect(videoSettingsConstraints(config, { imageCount: 1 }).ratioLabel).toBe("随首帧");
    expect(videoSettingsConstraints(config, { videoCount: 1 }, { videoEditOperation: "inpaint" })).toEqual({ ratioLabel: "随原视频", durationLocked: true });
    expect(videoSettingsConstraints(config, { characterCount: 1 }).ratioLabel).toBeUndefined();
});

test("a character card cover alone does not determine keyframe mode", () => {
    for (const model of h3Models) {
        const config = h3AspectConfig(model);
        expect(videoSettingsConstraints(config, { characterCount: 1 }).ratioLabel).toBeUndefined();
        expect(videoSettingsConstraints(config, { imageCount: 1, characterCount: 1 }, { videoStartFrameNodeId: "frame" }).ratioLabel).toBeUndefined();
        expect(videoSettingsConstraints(config, { imageCount: 1, characterCount: 1 }, { videoEndFrameNodeId: "frame" }).ratioLabel).toBeUndefined();
    }
    expect(videoSettingsConstraints(h3AspectConfig(), { characterCount: 1 }).ratioHelp).toContain("多素材参考生成使用所选比例");
    for (const style of h3StyleModels) {
        expect(videoSettingsConstraints(h3AspectConfig(style), { characterCount: 1 }).ratioHelp).toContain("所选比例只在没有参考图时生效");
    }
});

test("opaque non-H3 model IDs with declared controls and middleFrame use capability-driven constraints", () => {
    const base = h3AspectConfig("minimax-h3-max");
    const templateVideo = base.channels[0]!.modelProfiles!.find((p) => p.model === "minimax-h3-max")!.capabilityConfig!.video!;
    const channel = createModelChannel({
        id: "studio",
        baseUrl: "https://studio.example/v1",
        models: ["opaque-cinema-pro", "opaque-style-only"],
        modelProfiles: [
            {
                model: "opaque-cinema-pro",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: { version: 1, video: structuredClone(templateVideo) },
            },
            {
                model: "opaque-style-only",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        middleFrame: false,
                        operations: ["text_to_video", "image_to_video"],
                        controls: { seed: true, damageLevels: ["light", "medium", "heavy"] },
                    },
                },
            },
        ],
    });
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: "studio::opaque-cinema-pro" } }).config;
    expect(videoSettingsConstraints(config, { imageCount: 1 }).ratioLabel).toBe("随首帧图片");
    expect(videoSettingsConstraints(config, { imageCount: 1, audioCount: 1 }).ratioLabel).toBe("随首帧图片");
    expect(videoSettingsConstraints(config, { imageCount: 1, audioCount: 2 })).toEqual({});
    expect(videoSettingsConstraints(config, { imageCount: 1, characterCount: 1 }, { videoStartFrameNodeId: "frame" }).ratioHelp).toContain("多素材参考生成可组合关键帧与角色参考图");

    const styleConfig = { ...config, model: "studio::opaque-style-only" };
    expect(videoSettingsConstraints(styleConfig, { imageCount: 1 }).ratioLabel).toBe("随首帧图片");
    expect(videoSettingsConstraints(styleConfig, { characterCount: 1 }).ratioHelp).toContain("所选比例只在没有参考图时生效");
});

test("videoSettingsConstraints does not use controls as a proxy for frame ratio semantics", () => {
    const base = h3AspectConfig("minimax-h3-max");
    const templateVideo = base.channels[0]!.modelProfiles!.find((p) => p.model === "minimax-h3-max")!.capabilityConfig!.video!;
    const channel = createModelChannel({
        id: "studio",
        baseUrl: "https://studio.example/v1",
        models: ["seedance-with-seed", "frame-oprefs-no-controls"],
        modelProfiles: [
            {
                model: "seedance-with-seed",
                capability: "video",
                protocol: "newapi",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        taskTypeConstraints: true,
                        controls: { seed: true },
                    },
                },
            },
            {
                model: "frame-oprefs-no-controls",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        taskTypeConstraints: false,
                        controls: undefined,
                        middleFrame: undefined,
                        preferReferenceMode: undefined,
                        operationReferences: { image_to_video: { maxImages: 2, maxVideos: 0, maxAudios: 1 } },
                    },
                },
            },
        ],
    });
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: "studio::seedance-with-seed" } }).config;
    // Seedance-like model with controls.seed still uses Seedance constraints, not H3 keyframe copy.
    expect(videoSettingsConstraints(config, { imageCount: 1 }).ratioLabel).toBe("随首帧");
    expect(videoSettingsConstraints(config, { videoCount: 1 }, { videoEditOperation: "inpaint" })).toEqual({ ratioLabel: "随原视频", durationLocked: true });

    // A model declaring operationReferences.image_to_video without controls still gets keyframe ratio copy.
    const noControlsConfig = { ...config, model: "studio::frame-oprefs-no-controls" };
    expect(videoSettingsConstraints(noControlsConfig, { imageCount: 1 }).ratioLabel).toBe("随首帧图片");
    expect(videoSettingsConstraints(noControlsConfig, { imageCount: 1, audioCount: 2 })).toEqual({});
});

test("resolveCanvasVideoSettingsConstraints keeps ratio editable for image-dragged video nodes in default reference mode", () => {
    const base = h3AspectConfig("minimax-h3-max");
    const templateVideo = base.channels[0]!.modelProfiles!.find((p) => p.model === "minimax-h3-max")!.capabilityConfig!.video!;
    const channel = createModelChannel({
        id: "beeftv",
        baseUrl: "https://beeftv.cn/v1",
        models: ["happywan", "wan3.0-video"],
        modelProfiles: [
            {
                model: "happywan",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        controls: undefined,
                        middleFrame: undefined,
                        preferReferenceMode: undefined,
                        operations: ["text_to_video", "image_to_video", "reference_to_video", "extend", "inpaint"],
                        operationReferences: {
                            text_to_video: { maxImages: 0, maxVideos: 0, maxAudios: 0 },
                            image_to_video: { maxImages: 2, maxVideos: 0, maxAudios: 0 },
                            reference_to_video: { maxImages: 50, maxVideos: 10, maxAudios: 10 },
                        },
                        taskTypeConstraints: true,
                        lastFrameOnly: true,
                    },
                },
            },
            {
                model: "wan3.0-video",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        controls: undefined,
                        middleFrame: undefined,
                        preferReferenceMode: undefined,
                        operations: ["text_to_video", "image_to_video", "reference_to_video"],
                        operationReferences: {
                            text_to_video: { maxImages: 0, maxVideos: 0, maxAudios: 0 },
                            image_to_video: { maxImages: 2, maxVideos: 0, maxAudios: 0 },
                            reference_to_video: { maxImages: 10, maxVideos: 5, maxAudios: 5 },
                        },
                        taskTypeConstraints: false,
                    },
                },
            },
        ],
    });
    const happyWanConfig = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], model: "beeftv::happywan", videoModel: "beeftv::happywan" } }).config;
    const wan3Config = { ...happyWanConfig, model: "beeftv::wan3.0-video", videoModel: "beeftv::wan3.0-video" };
    const freshDraggedNode: CanvasNodeData = {
        id: "video-dragged",
        type: CanvasNodeType.Video,
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: { generationMode: "video" },
    };
    const oneImageInput = { textCount: 0, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 };
    const connectedIds = new Set(["img-1"]);

    // Default global preference ("all") resolves to reference_to_video -> ratio stays editable on both HappyWan and Wan 3.0.
    for (const cfg of [happyWanConfig, wan3Config]) {
        const req = buildCanvasGenerationRequirements(cfg, freshDraggedNode, "video", oneImageInput, "all", connectedIds);
        expect(req.videoOperation).toBe("reference_to_video");
        expect(
            resolveCanvasVideoSettingsConstraints({
                config: cfg,
                node: freshDraggedNode,
                input: req.input,
                preferredOperation: req.videoOperation,
                connectedImageNodeIds: connectedIds,
            }).ratioLabel,
        ).toBeUndefined();
    }

    // Explicit frame mode locks ratio with clear guidance back to reference mode.
    const frameNode: CanvasNodeData = { ...freshDraggedNode, metadata: { generationMode: "video", videoEditOperation: "image_to_video" } };
    const frameReq = buildCanvasGenerationRequirements(happyWanConfig, frameNode, "video", oneImageInput, "all", connectedIds);
    const frameConstraints = resolveCanvasVideoSettingsConstraints({
        config: happyWanConfig,
        node: frameNode,
        input: frameReq.input,
        preferredOperation: frameReq.videoOperation,
        connectedImageNodeIds: connectedIds,
    });
    expect(frameConstraints.ratioLabel).toBe("随首帧");
    expect(frameConstraints.ratioHelp).toContain("全能参考");

    // Global preference "frames" keeps frame ratio locking aligned with the mode switcher.
    const framesPrefReq = buildCanvasGenerationRequirements(happyWanConfig, freshDraggedNode, "video", oneImageInput, "frames", connectedIds);
    expect(
        resolveCanvasVideoSettingsConstraints({
            config: happyWanConfig,
            node: freshDraggedNode,
            input: framesPrefReq.input,
            preferredOperation: framesPrefReq.videoOperation,
            connectedImageNodeIds: connectedIds,
        }).ratioLabel,
    ).toBe("随首帧");

    // Disconnected stale videoStartFrameNodeId must not falsely lock ratio in reference mode.
    const staleFrameNode: CanvasNodeData = { ...freshDraggedNode, metadata: { generationMode: "video", videoStartFrameNodeId: "removed-img" } };
    const staleReq = buildCanvasGenerationRequirements(happyWanConfig, staleFrameNode, "video", oneImageInput, "all", connectedIds);
    expect(
        resolveCanvasVideoSettingsConstraints({
            config: happyWanConfig,
            node: staleFrameNode,
            input: staleReq.input,
            preferredOperation: staleReq.videoOperation,
            connectedImageNodeIds: connectedIds,
        }).ratioLabel,
    ).toBeUndefined();

    // Character card + 1 image on taskTypeConstraints model stays in reference mode even without explicit operation.
    expect(videoSettingsConstraints(happyWanConfig, { imageCount: 1, characterCount: 1 }).ratioLabel).toBeUndefined();

    // Connected explicit frame combined with 3 images, reference video, or reference audio upgrades to reference mode (editable ratio).
    const explicitFrameWithExtra = { videoEditOperation: "image_to_video" as const, videoStartFrameNodeId: "img-1" };
    expect(videoSettingsConstraints(happyWanConfig, { imageCount: 3 }, explicitFrameWithExtra).ratioLabel).toBeUndefined();
    expect(videoSettingsConstraints(happyWanConfig, { imageCount: 1, videoCount: 1 }, explicitFrameWithExtra).ratioLabel).toBeUndefined();
    expect(videoSettingsConstraints(happyWanConfig, { imageCount: 1, audioCount: 1 }, explicitFrameWithExtra).ratioLabel).toBeUndefined();

    // Connected explicit frame combined with reference video edit/extend locks to 原视频, never 随首帧 or frame ratioHelp.
    expect(videoSettingsConstraints(happyWanConfig, { imageCount: 1, videoCount: 1 }, { videoEditOperation: "inpaint", videoStartFrameNodeId: "img-1" })).toEqual({
        ratioLabel: "随原视频",
        durationLocked: true,
    });
    expect(videoSettingsConstraints(happyWanConfig, { imageCount: 1, videoCount: 1 }, { videoEditOperation: "extend", videoStartFrameNodeId: "img-1" })).toEqual({
        ratioLabel: "随原视频",
        durationLocked: false,
    });

    // Standalone last_frame on taskTypeConstraints model (HappyWan): label and help reflect 尾帧 rather than 首帧.
    expect(
        videoSettingsConstraints(happyWanConfig, { imageCount: 1 }, { videoEditOperation: "image_to_video", videoEndFrameNodeId: "img-1" }),
    ).toEqual({
        ratioLabel: "随尾帧",
        durationLocked: false,
        ratioHelp: "当前为尾帧模式，比例由尾帧图片决定。如需自选比例，请切换为上方「全能参考」模式。",
    });
    expect(
        videoSettingsConstraints(happyWanConfig, { imageCount: 2 }, { videoEditOperation: "image_to_video", videoStartFrameNodeId: "img-1", videoEndFrameNodeId: "img-2" }),
    ).toEqual({
        ratioLabel: "随首帧",
        durationLocked: false,
        ratioHelp: "当前为首尾帧模式，比例由首帧图片决定。如需自选比例，请切换为上方「全能参考」模式。",
    });

    // Switching from HappyWan standalone last_frame to a declared model without lastFrameOnly clears orphan videoEndFrameNodeId.
    const switchToWan3 = videoModelSelectionPatch(happyWanConfig, "beeftv::wan3.0-video", "16:9", {
        videoEndFrameNodeId: "img-1",
    });
    expect("videoEndFrameNodeId" in switchToWan3).toBe(true);
    expect(switchToWan3.videoEndFrameNodeId).toBeUndefined();

    // Switching to a model with lastFrameOnly: true preserves standalone videoEndFrameNodeId.
    const switchToHappyWan = videoModelSelectionPatch(happyWanConfig, "beeftv::happywan", "16:9", {
        videoEndFrameNodeId: "img-1",
    });
    expect("videoEndFrameNodeId" in switchToHappyWan).toBe(false);

    // Switching when both start and end frames are bound keeps end frame on end-frame-capable models.
    const switchBothFramesToWan3 = videoModelSelectionPatch(happyWanConfig, "beeftv::wan3.0-video", "16:9", {
        videoStartFrameNodeId: "img-1",
        videoEndFrameNodeId: "img-2",
    });
    expect("videoEndFrameNodeId" in switchBothFramesToWan3).toBe(false);

    // Post-routing sibling model resolution: stored text/frame-only sibling routes to omni sibling -> preference & constraints stay aligned.
    const routedChannel = createModelChannel({
        id: "beeftv",
        baseUrl: "https://beeftv.cn/v1",
        models: ["happywan-t2v", "happywan-omni"],
        modelProfiles: [
            {
                model: "happywan-t2v",
                displayName: "HappyWan",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        controls: undefined,
                        middleFrame: undefined,
                        preferReferenceMode: undefined,
                        operations: ["text_to_video"],
                        operationReferences: { text_to_video: { maxImages: 0, maxVideos: 0, maxAudios: 0 } },
                        taskTypeConstraints: true,
                    },
                },
            },
            {
                model: "happywan-omni",
                displayName: "HappyWan",
                capability: "video",
                protocol: "openai-videos",
                videoCapabilitiesVersion: "v1",
                capabilityConfig: {
                    version: 1,
                    video: {
                        ...structuredClone(templateVideo),
                        controls: undefined,
                        middleFrame: undefined,
                        preferReferenceMode: undefined,
                        operations: ["text_to_video", "image_to_video", "reference_to_video"],
                        operationReferences: {
                            text_to_video: { maxImages: 0, maxVideos: 0, maxAudios: 0 },
                            image_to_video: { maxImages: 2, maxVideos: 0, maxAudios: 0 },
                            reference_to_video: { maxImages: 50, maxVideos: 10, maxAudios: 10 },
                        },
                        taskTypeConstraints: true,
                    },
                },
            },
        ],
    });
    const routedBase = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [routedChannel], model: "beeftv::happywan-t2v", videoModel: "beeftv::happywan-t2v" } }).config;
    const routedNode: CanvasNodeData = { ...freshDraggedNode, metadata: { generationMode: "video", model: "beeftv::happywan-t2v" } };
    const preReq = buildCanvasGenerationRequirements(routedBase, routedNode, "video", oneImageInput, "all", connectedIds);
    expect(preReq.videoOperation).toBeUndefined();
    const postConfig = buildGenerationConfig(routedBase, routedNode, "video", preReq);
    expect(postConfig.model).toBe("beeftv::happywan-omni");
    const postOp = canvasVideoOperationPreference(postConfig, routedNode, preReq.input!, "all", undefined, connectedIds);
    expect(postOp).toBe("reference_to_video");
    expect(
        resolveCanvasVideoSettingsConstraints({
            config: postConfig,
            node: routedNode,
            input: preReq.input,
            preferredOperation: postOp,
            connectedImageNodeIds: connectedIds,
        }).ratioLabel,
    ).toBeUndefined();
});
