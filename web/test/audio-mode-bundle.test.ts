import { describe, expect, test } from "bun:test";

import { buildNodeGenerationContext, resolveCanvasNodeGenerationPreview } from "@/components/canvas/canvas-node-generation";
import {
    audioModelBundleSubtitle,
    audioModelSupportsVideoReference,
    buildAudioStemSeparationSubmitOptions,
    buildAudioVideoTranslationSubmitOptions,
    isAudioNodeVideoTranslationMode,
    resolveAudioModelBundle,
    resolveEffectiveAudioNodeState,
    stripCanvasMediaMentionTokens,
} from "@/lib/audio-mode-bundle";
import { canvasConnectionError } from "@/lib/canvas/canvas-connection-policy";
import { extractReferenceAudioFromVideoForTool } from "@/lib/canvas/extract-video-audio";
import { canvasNodeCostTarget, mediaToolCostTarget } from "@/lib/generation-cost-estimate";
import { hasDeclaredAudioMediaCapability, modelCompatibilityIssue, resolvedAudioSpeechProfile } from "@/lib/model-selection";
import { prepareAudioRetryConfig } from "@/pages/canvas/canvas-generation-retry-plan";
import { createModelChannel, defaultConfig, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeOpaqueMultiModeAudioConfig(options?: {
    includeVideoDubbing?: boolean;
    includeStemSeparation?: boolean;
    includeVideoTranslation?: boolean;
}): AiConfig {
    const includeVideoDubbing = options?.includeVideoDubbing ?? true;
    const includeStemSeparation = options?.includeStemSeparation ?? true;
    const includeVideoTranslation = options?.includeVideoTranslation ?? true;

    const profiles = [
        {
            model: "opaque-audio-2.0",
            displayName: "Opaque Audio 2.0",
            capability: "audio" as const,
            mediaCapabilitiesVersion: "v1",
            mediaCapabilities: {
                audio: {
                    operations: ["synthesize"],
                    referenceKinds: ["image" as const, "audio" as const],
                    maxOutputs: 1,
                    outputFormats: ["mp3", "wav", "ogg_opus"],
                    options: ["output_format", "sample_rate", "speed", "pitch", "volume", "instructions"],
                    controls: {
                        output_format: { type: "enum", enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
                        sample_rate: { type: "enum", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
                        speed: { type: "number", min: 0.5, max: 2, default: 1 },
                        pitch: { type: "integer", min: -12, max: 12, default: 0 },
                        volume: { type: "number", min: 0.5, max: 2, default: 1 },
                        audio_urls: { type: "array", max: 6 },
                    },
                },
            },
        },
        ...(includeVideoDubbing
            ? [
                  {
                      model: "opaque-audio-2.0-video-dubbing",
                      displayName: "Opaque Audio 2.0 视频配音",
                      capability: "audio" as const,
                      mediaCapabilitiesVersion: "v1",
                      mediaCapabilities: {
                          audio: {
                              operations: ["video_dubbing"],
                              referenceKinds: ["video" as const, "audio" as const],
                              maxOutputs: 1,
                              outputFormats: ["mp3", "wav", "ogg_opus"],
                              options: ["output_format", "sample_rate", "speed", "pitch", "volume"],
                              controls: {
                                  output_format: { type: "enum", enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
                                  sample_rate: { type: "enum", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
                                  speed: { type: "number", min: 0.5, max: 2, default: 1 },
                                  pitch: { type: "integer", min: -12, max: 12, default: 0 },
                                  volume: { type: "number", min: 0.5, max: 2, default: 1 },
                                  audio_urls: { type: "array", max: 6 },
                              },
                          },
                      },
                  },
              ]
            : []),
        ...(includeStemSeparation
            ? [
                  {
                      model: "opaque-audio-2.0-stem-separation",
                      displayName: "Opaque Audio 2.0 声音分离",
                      capability: "audio" as const,
                      mediaCapabilitiesVersion: "v1",
                      mediaCapabilities: {
                          audio: {
                              operations: ["stem_separation"],
                              referenceKinds: ["audio" as const],
                              maxOutputs: 6,
                              outputFormats: ["mp3", "wav", "ogg_opus"],
                              options: ["output_format", "sample_rate"],
                              controls: {
                                  output_format: { type: "enum", enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
                                  sample_rate: { type: "enum", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
                              },
                          },
                      },
                  },
              ]
            : []),
        ...(includeVideoTranslation
            ? [
                  {
                      model: "opaque-audio-2.0-video-translation",
                      displayName: "Opaque Audio 2.0 视频翻译",
                      capability: "video" as const,
                      mediaCapabilitiesVersion: "v1",
                      mediaCapabilities: {
                          video: {
                              operations: ["video_translation"],
                              referenceKinds: ["video" as const],
                              maxOutputs: 2,
                              outputFormats: ["mp4"],
                              options: ["target_language", "dialogue_enhancement", "output_format", "sample_rate"],
                              controls: {
                                  target_language: { type: "enum", enum: ["en", "ja", "zh"], default: "en" },
                                  dialogue_enhancement: { type: "enum", enum: ["off", "low", "medium", "high"], default: "off" },
                                  output_format: { type: "enum", enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
                                  sample_rate: { type: "enum", enum: [8000, 16000, 24000, 32000, 44100, 48000], default: 44100 },
                              },
                          },
                      },
                  },
              ]
            : []),
        {
            model: "plain-tts-1.0",
            displayName: "Plain TTS 1.0",
            capability: "audio" as const,
            mediaCapabilitiesVersion: "v1",
            mediaCapabilities: {
                audio: {
                    operations: ["synthesize"],
                    referenceKinds: [] as Array<"image" | "video" | "audio" | "subtitle">,
                    maxOutputs: 1,
                    outputFormats: ["mp3"],
                    options: ["voice", "speed"],
                },
            },
        },
    ];

    const channel = createModelChannel({
        id: "beeftv",
        name: "官方算力",
        enabled: true,
        scope: "system",
        baseUrl: "https://beeftv.app/v1",
        apiKey: "",
        interfaceType: "openai",
        models: profiles.map((p) => p.model),
        modelProfiles: profiles,
    });

    return {
        ...defaultConfig,
        model: "beeftv::opaque-audio-2.0",
        audioModel: "beeftv::opaque-audio-2.0",
        models: profiles.map((p) => `beeftv::${p.model}`),
        channels: [channel],
    };
}

function makeAudioNode(audioMode?: "dubbing" | "stem_separation" | "video_translation"): CanvasNodeData {
    return {
        id: "audio-node-1",
        type: CanvasNodeType.Audio,
        title: "音频节点",
        position: { x: 0, y: 0 },
        width: 320,
        height: 120,
        metadata: {
            model: "beeftv::opaque-audio-2.0",
            ...(audioMode ? { audioMode } : {}),
        },
    };
}

describe("audio-mode-bundle capability-driven grouping", () => {
    test("keeps only the base model in generic audio dropdown while discovering all sibling tools dynamically", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const selectableAudio = selectableModelsByCapability(config, "audio");
        expect(selectableAudio).toEqual(["beeftv::opaque-audio-2.0", "beeftv::plain-tts-1.0"]);

        const bundle = resolveAudioModelBundle(config, "beeftv::opaque-audio-2.0");
        expect(bundle).not.toBeNull();
        expect(bundle?.availableModes).toEqual(["dubbing", "stem_separation", "video_translation"]);
        expect(bundle?.videoDubbing?.modelOption).toBe("beeftv::opaque-audio-2.0-video-dubbing");
        expect(bundle?.stemSeparation?.modelOption).toBe("beeftv::opaque-audio-2.0-stem-separation");
        expect(bundle?.videoTranslation?.modelOption).toBe("beeftv::opaque-audio-2.0-video-translation");
        expect(audioModelBundleSubtitle(config, "beeftv::opaque-audio-2.0")).toBe(
            "配音 · 视频配音 · 分轨 · 翻译",
        );

        expect(resolveAudioModelBundle(config, "beeftv::plain-tts-1.0")).toBeNull();
        expect(audioModelBundleSubtitle(config, "beeftv::plain-tts-1.0")).toBe("");
    });

    test("composes partial subtitle when only a subset of sibling tools are enabled", () => {
        const config = makeOpaqueMultiModeAudioConfig({
            includeVideoDubbing: false,
            includeStemSeparation: true,
            includeVideoTranslation: false,
        });
        const bundle = resolveAudioModelBundle(config, "beeftv::opaque-audio-2.0");
        expect(bundle?.availableModes).toEqual(["dubbing", "stem_separation"]);
        expect(bundle?.subtitle).toBe("配音 · 分轨");
    });

    test("auto-routes dubbing mode to video_dubbing when 1 video is connected and computes duration-based cost target", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const state = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("dubbing"),
            inputSummary: { imageCount: 0, videoCount: 1, audioCount: 2, characterCount: 0 },
            referenceVideos: [{ durationMs: 15000 }],
        });
        expect(state.effectiveOperation).toBe("video_dubbing");
        expect(state.effectiveModelOption).toBe("beeftv::opaque-audio-2.0-video-dubbing");
        expect(state.effectiveMediaKind).toBe("audio");
        expect(state.autoVideoDubbing).toBe(true);
        expect(state.requiresPrompt).toBe(true);
        expect(state.durationSeconds).toBe(15);
        expect(state.compatibilityError).toBe("");

        const cost = canvasNodeCostTarget({
            mode: "audio",
            config,
            referenceImages: 0,
            referenceVideos: 1,
            prompt: "配音台词",
            effectiveAudioTarget: {
                modelKey: state.effectiveModelOption,
                kind: state.effectiveMediaKind,
                seconds: state.durationSeconds,
            },
        });
        expect(cost).toEqual({
            modelKey: "beeftv::opaque-audio-2.0-video-dubbing",
            kind: "audio",
            parameters: { count: "1", seconds: "15" },
            text: "配音台词",
        });

        // Rejects mixing image with video dubbing
        const mixed = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("dubbing"),
            inputSummary: { imageCount: 1, videoCount: 1, audioCount: 0, characterCount: 0 },
        });
        expect(mixed.compatibilityError).toContain("参考图");
    });

    test("resolves stem_separation and video_translation modes with empty-prompt support and accurate cost targets", () => {
        const config = makeOpaqueMultiModeAudioConfig();

        const stemMissing = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("stem_separation"),
            inputSummary: { imageCount: 0, videoCount: 0, audioCount: 0, characterCount: 0 },
        });
        expect(stemMissing.requiresPrompt).toBe(false);
        expect(stemMissing.compatibilityError).toContain("音频或视频节点");

        const stemFromVideo = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("stem_separation"),
            inputSummary: { imageCount: 0, videoCount: 1, audioCount: 0, characterCount: 0 },
            referenceVideos: [{ durationMs: 24000 }],
        });
        expect(stemFromVideo.effectiveOperation).toBe("stem_separation");
        expect(stemFromVideo.compatibilityError).toBe("");
        expect(stemFromVideo.durationSeconds).toBe(24);

        const stemMixedAudioVideo = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("stem_separation"),
            inputSummary: { imageCount: 0, videoCount: 1, audioCount: 1, characterCount: 0 },
        });
        expect(stemMixedAudioVideo.compatibilityError).toContain("只能处理 1 个");

        const stemReady = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("stem_separation"),
            inputSummary: { imageCount: 0, videoCount: 0, audioCount: 1, characterCount: 0 },
            referenceAudios: [{ durationMs: 30000 }],
        });
        expect(stemReady.effectiveOperation).toBe("stem_separation");
        expect(stemReady.effectiveModelOption).toBe("beeftv::opaque-audio-2.0-stem-separation");
        expect(stemReady.compatibilityError).toBe("");
        expect(stemReady.durationSeconds).toBe(30);

        const stemCost = canvasNodeCostTarget({
            mode: "audio",
            config,
            referenceImages: 0,
            referenceVideos: 0,
            prompt: "",
            effectiveAudioTarget: {
                modelKey: stemReady.effectiveModelOption,
                kind: stemReady.effectiveMediaKind,
                seconds: stemReady.durationSeconds,
                allowEmptyPrompt: true,
            },
        });
        expect(stemCost).toEqual({
            modelKey: "beeftv::opaque-audio-2.0-stem-separation",
            kind: "audio",
            parameters: { count: "1", seconds: "30" },
        });
        expect(
            canvasNodeCostTarget({
                mode: "audio",
                config: { ...config, model: "beeftv::plain-tts-1.0", audioModel: "beeftv::plain-tts-1.0" },
                referenceImages: 0,
                referenceVideos: 0,
                prompt: "   ",
            }),
        ).toBeNull();

        const transReady = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("video_translation"),
            inputSummary: { imageCount: 0, videoCount: 1, audioCount: 0, characterCount: 0 },
            referenceVideos: [{ durationMs: 12500 }],
        });
        expect(transReady.effectiveOperation).toBe("video_translation");
        expect(transReady.effectiveMediaKind).toBe("video");
        expect(transReady.requiresPrompt).toBe(false);
        expect(transReady.compatibilityError).toBe("");
        expect(transReady.durationSeconds).toBe(12.5);

        const transCost = canvasNodeCostTarget({
            mode: "audio",
            config,
            referenceImages: 0,
            referenceVideos: 1,
            prompt: "",
            effectiveAudioTarget: {
                modelKey: transReady.effectiveModelOption,
                kind: transReady.effectiveMediaKind,
                seconds: transReady.durationSeconds,
            },
        });
        expect(transCost).toEqual({
            modelKey: "beeftv::opaque-audio-2.0-video-translation",
            kind: "video",
            parameters: { count: "1", seconds: "12.5" },
        });

        // Dialog helper produces identical duration-aware target
        expect(
            mediaToolCostTarget({
                modelKey: "beeftv::opaque-audio-2.0-video-translation",
                kind: "video",
                durationMs: 12500,
            }),
        ).toEqual(transCost);
    });

    test("allows 1 video reference on bundled audio models while blocking it on plain TTS models", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        expect(audioModelSupportsVideoReference(config, "beeftv::opaque-audio-2.0")).toBe(true);
        expect(audioModelSupportsVideoReference(config, "beeftv::plain-tts-1.0")).toBe(false);

        const bundledOneVideo = modelCompatibilityIssue(config, "beeftv::opaque-audio-2.0", {
            capability: "audio",
            input: { textCount: 1, imageCount: 0, videoCount: 1, audioCount: 0, characterCount: 0 },
        });
        expect(bundledOneVideo).toBeNull();

        const bundledTwoVideos = modelCompatibilityIssue(config, "beeftv::opaque-audio-2.0", {
            capability: "audio",
            input: { textCount: 1, imageCount: 0, videoCount: 2, audioCount: 0, characterCount: 0 },
        });
        expect(bundledTwoVideos?.reason).toContain("最多支持 1 个参考视频");

        const plainOneVideo = modelCompatibilityIssue(config, "beeftv::plain-tts-1.0", {
            capability: "audio",
            input: { textCount: 1, imageCount: 0, videoCount: 1, audioCount: 0, characterCount: 0 },
        });
        expect(plainOneVideo?.reason).toContain("不支持参考视频");
    });

    test("adapts AudioSpeechProfile controls per effective tool model including video_translation", () => {
        const config = makeOpaqueMultiModeAudioConfig();

        const synthProfile = resolvedAudioSpeechProfile(config, "beeftv::opaque-audio-2.0");
        expect(synthProfile.showInstructions).toBe(true);
        expect(synthProfile.showSpeed).toBe(true);
        expect(synthProfile.showSampleRate).toBe(true);

        const dubProfile = resolvedAudioSpeechProfile(config, "beeftv::opaque-audio-2.0-video-dubbing");
        expect(dubProfile.showInstructions).toBe(false);
        expect(dubProfile.showSpeed).toBe(true);
        expect(dubProfile.showSampleRate).toBe(true);

        const stemProfile = resolvedAudioSpeechProfile(config, "beeftv::opaque-audio-2.0-stem-separation");
        expect(stemProfile.showInstructions).toBe(false);
        expect(stemProfile.showSpeed).toBe(false);
        expect(stemProfile.showSampleRate).toBe(true);

        const transProfile = resolvedAudioSpeechProfile(config, "beeftv::opaque-audio-2.0-video-translation");
        expect(transProfile.showInstructions).toBe(false);
        expect(transProfile.showSpeed).toBe(false);
        expect(transProfile.showSampleRate).toBe(true);
        expect(transProfile.formats.map((f) => f.value)).toEqual(["mp3", "wav", "ogg_opus"]);
    });

    test("allows wiring 1 video node to an audio node when bundled audio models exist and rejects >1 or TTS-only configs", () => {
        const bundledConfig = makeOpaqueMultiModeAudioConfig();
        const video1: CanvasNodeData = {
            id: "vid-1",
            type: CanvasNodeType.Video,
            title: "视频1",
            position: { x: 0, y: 0 },
            width: 360,
            height: 220,
            metadata: { content: "https://example.com/v1.mp4", durationMs: 15000 },
        };
        const video2: CanvasNodeData = { ...video1, id: "vid-2", title: "视频2" };
        const audioTarget = makeAudioNode();
        const nodes = [video1, video2, audioTarget];

        expect(canvasConnectionError(bundledConfig, nodes, [], { fromNodeId: "vid-1", toNodeId: audioTarget.id })).toBe("");
        expect(
            canvasConnectionError(
                bundledConfig,
                nodes,
                [{ id: "c1", fromNodeId: "vid-1", toNodeId: audioTarget.id }],
                { fromNodeId: "vid-2", toNodeId: audioTarget.id },
            ),
        ).toContain("最多连接 1 个参考视频");

        const plainOnlyConfig = makeOpaqueMultiModeAudioConfig({
            includeVideoDubbing: false,
            includeStemSeparation: false,
            includeVideoTranslation: false,
        });
        expect(canvasConnectionError(plainOnlyConfig, nodes, [], { fromNodeId: "vid-1", toNodeId: audioTarget.id })).toContain(
            "不能连接参考视频",
        );
    });

    test("enforces character count and base referenceKinds in bundled synthesize mode", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const multiChar = resolveEffectiveAudioNodeState({
            config,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("dubbing"),
            inputSummary: { imageCount: 0, videoCount: 0, audioCount: 0, characterCount: 2 },
        });
        expect(multiChar.compatibilityError).toContain("一个角色卡");

        // Strip image from baseCapability.referenceKinds to verify capability-driven check
        const audioOnlyBase = structuredClone(config);
        const baseProfile = audioOnlyBase.channels[0].modelProfiles?.find((p) => p.model === "opaque-audio-2.0");
        if (baseProfile?.mediaCapabilities && "audio" in baseProfile.mediaCapabilities && baseProfile.mediaCapabilities.audio) {
            baseProfile.mediaCapabilities.audio.referenceKinds = ["audio"];
        }
        const unsupportedImage = resolveEffectiveAudioNodeState({
            config: audioOnlyBase,
            modelOption: "beeftv::opaque-audio-2.0",
            node: makeAudioNode("dubbing"),
            inputSummary: { imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 },
        });
        expect(unsupportedImage.compatibilityError).toContain("不支持连接参考图");
    });

    test("routes audio retry with connected video to video_dubbing while keeping selectable base model persisted", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const node = makeAudioNode("dubbing");
        node.metadata = {
            ...node.metadata,
            audioInstructions: "should be cleared for video_dubbing",
            audioSampleRate: "48000",
        };
        const prepared = prepareAudioRetryConfig({
            effectiveConfig: config,
            generationSourceNode: node,
            generationConfig: config,
            context: {
                prompt: "给视频配音",
                referenceImages: [],
                referenceVideos: [{ id: "vid-1", name: "v.mp4", type: "video/mp4", url: "https://example.com/v.mp4", durationMs: 12000 }],
                referenceAudios: [],
                characterReferences: [],
                resolvedCharacterVersions: [],
                resolvedCharacterVoices: [],
                textCount: 1,
                imageCount: 0,
                videoCount: 1,
                audioCount: 0,
            } as any,
        });
        expect("error" in prepared).toBe(false);
        if ("error" in prepared) return;
        expect(prepared.audioOperation).toBe("video_dubbing");
        expect(prepared.config.model).toBe("beeftv::opaque-audio-2.0-video-dubbing");
        expect(prepared.config.audioInstructions).toBe("");
        expect(prepared.persistedModel).toBe("beeftv::opaque-audio-2.0");
    });

    test("builds normalized stem separation and video translation submit options from node metadata", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const bundle = resolveAudioModelBundle(config, "beeftv::opaque-audio-2.0")!;
        const node = makeAudioNode("video_translation");
        node.metadata = {
            ...node.metadata,
            audioFormat: "ogg_opus",
            audioSampleRate: "16000",
            videoTranslationTargetLanguage: "ja",
            videoTranslationDialogueEnhancement: "high",
            videoTranslationAuxMode: "glossaries",
            videoTranslationGlossaries: [
                { source: " 牛肉粉 ", target: " BeefTV " },
                { source: "", target: "ignored" },
            ],
            videoTranslationSubtitleText: "1\n00:00:00,000 --> 00:00:02,000\nIgnored when glossaries selected",
        };
        const stemOpts = buildAudioStemSeparationSubmitOptions({
            node,
            nodeConfig: config,
            capability: bundle.stemSeparation!.capability,
            modelOption: bundle.stemSeparation!.modelOption,
            prompt: "  提取人声  ",
        });
        expect(stemOpts).toEqual({
            modelOption: "beeftv::opaque-audio-2.0-stem-separation",
            prompt: "提取人声",
            outputFormat: "ogg_opus",
            sampleRate: "48000",
        });

        const transOpts = buildAudioVideoTranslationSubmitOptions({
            node,
            nodeConfig: config,
            capability: bundle.videoTranslation!.capability,
            modelOption: bundle.videoTranslation!.modelOption,
        });
        expect(transOpts).toEqual({
            modelOption: "beeftv::opaque-audio-2.0-video-translation",
            targetLanguage: "ja",
            targetLanguageLabel: "日语 (ja)",
            dialogueEnhancement: "high",
            glossaries: [{ source: "牛肉粉", target: "BeefTV" }],
            subtitleText: "",
            outputFormat: "ogg_opus",
            sampleRate: "48000",
        });
    });

    test("extractReferenceAudioFromVideoForTool prefers backend FFmpeg and falls back to client FFmpeg", async () => {
        const videoNode: CanvasNodeData = {
            id: "vid-src",
            type: CanvasNodeType.Video,
            title: "采访片段",
            position: { x: 0, y: 0 },
            width: 360,
            height: 220,
            metadata: { storageKey: "resource:res-v1", content: "/api/resources/res-v1/file", durationMs: 18000 },
        };

        const fromBackend = await extractReferenceAudioFromVideoForTool(
            { sourceNode: videoNode, projectId: "proj-1", clientOperationId: "op-1" },
            {
                canDeriveViaBackend: () => true,
                deriveViaBackend: async () => ({
                    audio: { url: "/api/resources/res-a1/file", storageKey: "resource:res-a1", bytes: 1024, mimeType: "audio/mpeg", durationMs: 18000 },
                    mutedVideo: { url: "/api/resources/res-mv1/file", storageKey: "resource:res-mv1", bytes: 2048, mimeType: "video/mp4", durationMs: 18000 },
                    durationMs: 18000,
                }),
                extractViaFFmpeg: async () => {
                    throw new Error("should not call browser FFmpeg when backend succeeded");
                },
            },
        );
        expect(fromBackend.storageKey).toBe("resource:res-a1");
        expect(fromBackend.durationMs).toBe(18000);
        expect(fromBackend.type).toBe("audio/mpeg");

        const fromFallback = await extractReferenceAudioFromVideoForTool(
            { sourceNode: videoNode, projectId: "proj-1", clientOperationId: "op-2" },
            {
                canDeriveViaBackend: () => false,
                extractViaFFmpeg: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mpeg" }),
                uploadAudio: async () => ({
                    url: "/api/resources/res-a2/file",
                    storageKey: "resource:res-a2",
                    bytes: 3,
                    mimeType: "audio/mpeg",
                    durationMs: 18000,
                }),
            },
        );
        expect(fromFallback.storageKey).toBe("resource:res-a2");
        expect(fromFallback.durationMs).toBe(18000);
    });

    test("hasDeclaredAudioMediaCapability identifies declared managed audio models for empty-prompt pricing", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        expect(hasDeclaredAudioMediaCapability(config, "beeftv::plain-tts-1.0")).toBe(true);
        expect(hasDeclaredAudioMediaCapability(config, "beeftv::opaque-audio-2.0")).toBe(true);
        expect(hasDeclaredAudioMediaCapability(config, "beeftv::unknown-model")).toBe(false);
    });

    test("preserves connected video on audio nodes when prompt explicitly @-mentions a reference audio", () => {
        const videoNode: CanvasNodeData = {
            id: "vid-1",
            type: CanvasNodeType.Video,
            title: "宣传片",
            position: { x: 0, y: 0 },
            width: 360,
            height: 220,
            metadata: { content: "https://example.com/v1.mp4", durationMs: 15000 },
        };
        const voiceNode: CanvasNodeData = {
            id: "aud-ref-1",
            type: CanvasNodeType.Audio,
            title: "男声样本",
            position: { x: 0, y: 260 },
            width: 320,
            height: 120,
            metadata: { storageKey: "resource:res-voice-1", mimeType: "audio/mpeg", durationMs: 6000 },
        };
        const audioTarget = makeAudioNode("dubbing");
        const nodes = [videoNode, voiceNode, audioTarget];
        const connections = [
            { id: "c-v", fromNodeId: videoNode.id, toNodeId: audioTarget.id },
            { id: "c-a", fromNodeId: voiceNode.id, toNodeId: audioTarget.id },
        ];
        const prompt = "@[node:aud-ref-1] 欢迎来到 BeefTV";

        const preview = resolveCanvasNodeGenerationPreview(audioTarget, "audio", prompt, nodes, connections, []);
        expect(preview.inputSummary.videoCount).toBe(1);
        expect(preview.inputSummary.audioCount).toBe(1);
        expect(preview.referenceVideos).toHaveLength(1);
        expect(preview.referenceAudios).toHaveLength(1);

        const built = buildNodeGenerationContext(audioTarget.id, nodes, connections, prompt, []);
        expect(built.videoCount).toBe(1);
        expect(built.audioCount).toBe(1);
        expect(built.referenceVideos[0]?.id).toBe("vid-1");
        expect(built.referenceAudios[0]?.storageKey).toBe("resource:res-voice-1");
        expect(built.prompt).toBe("@音频1 欢迎来到 BeefTV");
    });

    test("strips canvas @ media mention tokens from stem separation prompts", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const bundle = resolveAudioModelBundle(config, "beeftv::opaque-audio-2.0")!;
        const node = makeAudioNode("stem_separation");

        expect(stripCanvasMediaMentionTokens("@[asset:a1]")).toBe("");
        expect(stripCanvasMediaMentionTokens("  @[node:v1]  提取人声和配乐  ")).toBe("提取人声和配乐");
        expect(stripCanvasMediaMentionTokens("@音频1")).toBe("");

        const onlyMention = buildAudioStemSeparationSubmitOptions({
            node,
            nodeConfig: config,
            capability: bundle.stemSeparation!.capability,
            modelOption: bundle.stemSeparation!.modelOption,
            prompt: "@[asset:audio-asset-1]",
        });
        expect(onlyMention.prompt).toBe("");

        const withInstruction = buildAudioStemSeparationSubmitOptions({
            node,
            nodeConfig: config,
            capability: bundle.stemSeparation!.capability,
            modelOption: bundle.stemSeparation!.modelOption,
            prompt: "@[node:vid-1] 只保留人声与吉他",
        });
        expect(withInstruction.prompt).toBe("只保留人声与吉他");
    });

    test("fails closed in prepareAudioRetryConfig for stem_separation and video_translation modes", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const baseContext = {
            prompt: "",
            referenceImages: [],
            referenceVideos: [{ id: "vid-1", name: "v.mp4", type: "video/mp4", url: "https://example.com/v.mp4", durationMs: 12000 }],
            referenceAudios: [],
            characterReferences: [],
            resolvedCharacterVersions: [],
            resolvedCharacterVoices: [],
            textCount: 0,
            imageCount: 0,
            videoCount: 1,
            audioCount: 0,
        };

        const stemRetry = prepareAudioRetryConfig({
            effectiveConfig: config,
            generationSourceNode: makeAudioNode("stem_separation"),
            generationConfig: config,
            context: baseContext as any,
        });
        expect("error" in stemRetry).toBe(true);
        if ("error" in stemRetry) {
            expect(stemRetry.error).toContain("开始分离");
        }

        const transRetry = prepareAudioRetryConfig({
            effectiveConfig: config,
            generationSourceNode: makeAudioNode("video_translation"),
            generationConfig: config,
            context: baseContext as any,
        });
        expect("error" in transRetry).toBe(true);
        if ("error" in transRetry) {
            expect(transRetry.error).toContain("开始翻译");
        }
    });

    test("extractReferenceAudioFromVideoForTool uses backend FFmpeg for owned resource videoRef without sourceNode", async () => {
        const fromAssetRef = await extractReferenceAudioFromVideoForTool(
            {
                videoRef: {
                    id: "asset-v1",
                    name: "素材库视频",
                    type: "video/mp4",
                    url: "/api/resources/res-v9/file",
                    storageKey: "resource:res-v9",
                    durationMs: 22000,
                },
                projectId: "proj-1",
                clientOperationId: "op-3",
            },
            {
                canDeriveViaBackend: (node) => node.metadata?.storageKey === "resource:res-v9",
                deriveViaBackend: async () => ({
                    audio: { url: "/api/resources/res-a9/file", storageKey: "resource:res-a9", bytes: 2048, mimeType: "audio/mpeg", durationMs: 22000 },
                    mutedVideo: { url: "/api/resources/res-mv9/file", storageKey: "resource:res-mv9", bytes: 4096, mimeType: "video/mp4", durationMs: 22000 },
                    durationMs: 22000,
                }),
                extractViaFFmpeg: async () => {
                    throw new Error("should not fall back to browser FFmpeg for owned resource ref");
                },
            },
        );
        expect(fromAssetRef.storageKey).toBe("resource:res-a9");
        expect(fromAssetRef.sourceNodeId).toBeUndefined();
        expect(fromAssetRef.durationMs).toBe(22000);
    });

    test("isAudioNodeVideoTranslationMode resolves fallback model consistently", () => {
        const config = makeOpaqueMultiModeAudioConfig();
        const unsetModelNode: CanvasNodeData = {
            ...makeAudioNode("video_translation"),
            metadata: { audioMode: "video_translation" },
        };
        expect(isAudioNodeVideoTranslationMode(config, unsetModelNode)).toBe(true);
        expect(isAudioNodeVideoTranslationMode(config, makeAudioNode("dubbing"))).toBe(false);
        expect(
            isAudioNodeVideoTranslationMode(
                makeOpaqueMultiModeAudioConfig({ includeVideoTranslation: false }),
                unsetModelNode,
            ),
        ).toBe(false);
    });

    test("binds dedicated tools to their longest matching base model prefix and supports base-declared multi-mode operations", () => {
        const baseConfig = makeOpaqueMultiModeAudioConfig({
            includeVideoDubbing: false,
            includeStemSeparation: false,
            includeVideoTranslation: false,
        });
        const baseChannel = baseConfig.channels![0]!;
        const extraProfiles = [
            {
                model: "opaque-audio-2.0-pro",
                displayName: "Opaque Audio 2.0 Pro",
                capability: "audio" as const,
                mediaCapabilitiesVersion: "v1",
                mediaCapabilities: {
                    audio: {
                        operations: ["synthesize"],
                        options: [],
                        referenceKinds: ["audio" as const],
                        maxOutputs: 1,
                        outputFormats: ["mp3"],
                    },
                },
            },
            {
                model: "opaque-audio-2.0-pro-video-dubbing",
                displayName: "Opaque Audio 2.0 Pro 视频配音",
                capability: "audio" as const,
                mediaCapabilitiesVersion: "v1",
                mediaCapabilities: {
                    audio: {
                        operations: ["video_dubbing"],
                        options: [],
                        referenceKinds: ["video" as const, "audio" as const],
                        maxOutputs: 1,
                        outputFormats: ["mp3"],
                    },
                },
            },
            {
                model: "unified-audio-3.0",
                displayName: "Unified Audio 3.0",
                capability: "audio" as const,
                mediaCapabilitiesVersion: "v1",
                mediaCapabilities: {
                    audio: {
                        operations: ["synthesize", "video_dubbing", "stem_separation"],
                        options: [],
                        referenceKinds: ["video" as const, "audio" as const],
                        maxOutputs: 6,
                        outputFormats: ["mp3", "wav"],
                    },
                },
            },
        ];
        const overlappingConfig: AiConfig = {
            ...baseConfig,
            channels: [
                {
                    ...baseChannel,
                    models: [...baseChannel.models, ...extraProfiles.map((p) => p.model)],
                    modelProfiles: [...(baseChannel.modelProfiles ?? []), ...extraProfiles],
                },
            ],
        };

        // Plain base must NOT hijack opaque-audio-2.0-pro's dedicated sibling tool.
        expect(resolveAudioModelBundle(overlappingConfig, "beeftv::opaque-audio-2.0")).toBeNull();
        const proBundle = resolveAudioModelBundle(overlappingConfig, "beeftv::opaque-audio-2.0-pro");
        expect(proBundle?.videoDubbing?.modelId).toBe("opaque-audio-2.0-pro-video-dubbing");

        // Unified base declaring multiple operations directly gets modes without separate siblings.
        const unifiedBundle = resolveAudioModelBundle(overlappingConfig, "beeftv::unified-audio-3.0");
        expect(unifiedBundle?.availableModes).toEqual(["dubbing", "stem_separation"]);
        expect(unifiedBundle?.videoDubbing?.modelOption).toBe("beeftv::unified-audio-3.0");
        expect(unifiedBundle?.stemSeparation?.modelOption).toBe("beeftv::unified-audio-3.0");
    });

    test("prepareAudioRetryConfig re-normalizes audio options against narrower video_dubbing sibling capability", () => {
        const baseConfig = makeOpaqueMultiModeAudioConfig();
        const channel = baseConfig.channels![0]!;
        const narrowedConfig: AiConfig = {
            ...baseConfig,
            channels: [
                {
                    ...channel,
                    modelProfiles: (channel.modelProfiles ?? []).map((profile) =>
                        profile.model === "opaque-audio-2.0-video-dubbing"
                            ? {
                                  ...profile,
                                  mediaCapabilities: {
                                      audio: {
                                          ...profile.mediaCapabilities!.audio!,
                                          outputFormats: ["mp3"],
                                          controls: {
                                              ...profile.mediaCapabilities!.audio!.controls,
                                              output_format: { type: "enum", enum: ["mp3"], default: "mp3" },
                                          },
                                      },
                                  },
                              }
                            : profile,
                    ),
                },
            ],
        };
        const sourceNode: CanvasNodeData = {
            ...makeAudioNode("dubbing"),
            metadata: {
                model: "beeftv::opaque-audio-2.0",
                audioMode: "dubbing",
                audioFormat: "ogg_opus",
            },
        };
        const retry = prepareAudioRetryConfig({
            effectiveConfig: narrowedConfig,
            generationSourceNode: sourceNode,
            generationConfig: narrowedConfig,
            context: {
                prompt: "配音",
                textCount: 1,
                imageCount: 0,
                videoCount: 1,
                audioCount: 0,
                characterReferences: [],
                referenceImages: [],
                referenceVideos: [{ id: "v1", name: "v", type: "video/mp4", url: "/v.mp4", durationMs: 8000 }],
                referenceAudios: [],
                hasVisualReference: true,
            },
        });
        expect("error" in retry).toBe(false);
        if (!("error" in retry)) {
            expect(retry.audioOperation).toBe("video_dubbing");
            expect(retry.config.model).toBe("beeftv::opaque-audio-2.0-video-dubbing");
            expect(retry.config.audioFormat).toBe("mp3");
        }
    });
});
