import { describe, expect, it } from "bun:test";

import { mergeFetchedChannelModelProfiles, sanitizeChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { findCloudDepthCaptureTool, listReadyCloudDepthCaptureTools } from "@/lib/canvas/canvas-cloud-depth-capture";
import { createDefaultUpscaleSettings, upscaleParamsForNode } from "@/lib/canvas/canvas-upscale";
import { buildReverseTargetModelOptions } from "@/lib/canvas/video-reverse-prompt";
import { mediaReviewModelOptions } from "@/lib/media-review-model";
import { serviceModelProfile } from "@/lib/model-service-presets";
import type { ModelProtocolDefinition } from "@/lib/model-protocols";
import { listDeclaredMediaTools } from "@/lib/seed-audio-tools";
import { describeTranscriptionMode, listCustomTranscriptionModels } from "@/lib/timeline/transcription-model-selection";
import { mergeUpscaleModelChoices, resolveMergedUpscaleModelChoice, upscaleChoiceKey } from "@/services/api/media-upscale";
import type { AiConfig, ModelChannel } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeBaseConfig(channels: ModelChannel[]): AiConfig {
    return {
        channelMode: "remote",
        baseUrl: "",
        apiKey: "",
        apiFormat: "openai",
        channels,
        model: "",
        imageModel: "",
        videoModel: "",
        textModel: "",
        audioModel: "",
        assistantModel: "",
        mediaReviewModel: "",
        aspectRatio: "16:9",
        imageSize: "1024x1024",
        imageQuality: "high",
        imageCount: "1",
        videoDuration: "5",
        videoResolution: "720p",
        videoGenerateAudio: "true",
        videoWatermark: "false",
        audioVoice: "alloy",
        audioFormat: "mp3",
        audioSpeed: "1",
        audioInstructions: "",
        systemPrompt: "",
    };
}

describe("Universal third-party BYOK protocol coverage", () => {
    it("discovers custom upscale and smart-erase tools from managed-media-v1 and protocol plugins without cross-type leakage", () => {
        const defs: ModelProtocolDefinition[] = [
            {
                value: "custom-up-img",
                label: "Custom Image Upscaler",
                capability: "image",
                create: "POST /v1/upscale",
                contentType: "application/json",
                media: "url",
                enabled: true,
                operations: ["upscale"],
            },
            {
                value: "custom-erase-vid",
                label: "Custom Video Erase",
                capability: "video",
                create: "POST /v1/erase",
                contentType: "application/json",
                media: "url",
                enabled: true,
                operations: ["subtitle_erase", "watermark_erase", "privacy_protect"],
            },
        ];

        const config = makeBaseConfig([
            {
                id: "compat-gw",
                name: "自建媒体服务",
                baseUrl: "https://media.example.com/v1",
                apiKey: "k1",
                apiFormat: "openai",
                enabled: true,
                models: ["up-vid-v1", "erase-v1"],
                modelProfiles: [
                    {
                        model: "up-vid-v1",
                        displayName: "超分视频 v1",
                        capability: "" as unknown as "video",
                        mediaProtocolVersion: "managed-media-v1",
                        mediaCapabilitiesVersion: "v1",
                        mediaCapabilities: {
                            upscale: { operations: ["upscale"], options: [], referenceKinds: ["video"], maxOutputs: 1 },
                        },
                    },
                    {
                        model: "erase-v1",
                        displayName: "智能擦除 v1",
                        capability: "" as unknown as "video",
                        mediaProtocolVersion: "managed-media-v1",
                        mediaCapabilitiesVersion: "v1",
                        mediaCapabilities: {
                            video: { operations: ["subtitle_erase", "watermark_erase"], options: [], referenceKinds: ["video"], maxOutputs: 1 },
                        },
                    },
                ],
            },
            {
                id: "byok-plugin-ch",
                name: "插件渠道",
                baseUrl: "https://plugin.example.com",
                apiKey: "k2",
                apiFormat: "openai",
                enabled: true,
                models: ["realesrgan", "privacy-clean"],
                modelProfiles: [
                    { model: "realesrgan", capability: "image", protocol: "custom-up-img" },
                    { model: "privacy-clean", capability: "video", protocol: "custom-erase-vid" },
                ],
            },
        ]);

        const imgUpscalers = listDeclaredMediaTools(config, "image", "upscale", defs);
        expect(imgUpscalers.map((t) => t.modelOption)).toEqual(["byok-plugin-ch::realesrgan"]);

        const vidUpscalers = listDeclaredMediaTools(config, "video", "upscale", defs);
        expect(vidUpscalers.map((t) => t.modelOption)).toEqual(["compat-gw::up-vid-v1"]);

        const watermarkTools = listDeclaredMediaTools(config, "video", "watermark_erase", defs);
        expect(watermarkTools.map((t) => t.modelOption)).toEqual(["compat-gw::erase-v1", "byok-plugin-ch::privacy-clean"]);

        const privacyTools = listDeclaredMediaTools(config, "video", "privacy_protect", defs);
        expect(privacyTools.map((t) => t.modelOption)).toEqual(["byok-plugin-ch::privacy-clean"]);
    });

    it("merges official and custom upscale choices and omits official targetShortEdge on custom channels", () => {
        const merged = mergeUpscaleModelChoices(
            [{ id: "topaz-proteus", label: "Proteus", mode: "precision", scales: [1, 2, 3, 4], outputFormats: ["mp4"], billingMode: "mps_video_seconds" }],
            [{ channelId: "custom-up", channelName: "自建超分", modelId: "vid-up-4x", modelLabel: "VidUp 4x", isManagedBeefTV: false }],
            "video",
        );
        expect(merged).toHaveLength(2);
        expect(upscaleChoiceKey(merged[0])).toBe("topaz-proteus");
        expect(upscaleChoiceKey(merged[1])).toBe("custom-up::vid-up-4x");

        const pickedCustom = resolveMergedUpscaleModelChoice(merged, "video", { model: "vid-up-4x", channelId: "custom-up", explicit: true });
        expect(pickedCustom?.channelId).toBe("custom-up");
        expect(pickedCustom?.isManagedBeefTV).toBe(false);

        const settings = {
            ...createDefaultUpscaleSettings(),
            videoTargetShortEdge: 1080,
            video: { mode: "precision" as const, model: "vid-up-4x", channelId: "custom-up", explicit: true },
        };
        const videoNode = { id: "v1", type: CanvasNodeType.Video, title: "clip", position: { x: 0, y: 0 }, width: 320, height: 180 } as CanvasNodeData;
        const params = upscaleParamsForNode(settings, videoNode, "res_1");
        expect(params.channelId).toBe("custom-up");
        expect(params.model).toBe("vid-up-4x");
        expect(params.targetShortEdge).toBeUndefined();
    });

    it("lists multiple ready cloud depth capture tools and respects preferredModelOption on retry", () => {
        const config = makeBaseConfig([
            {
                id: "beeftv",
                name: "官方算力",
                baseUrl: "https://beeftv.cn/v1",
                apiKey: "k0",
                credentialRef: "beeftv",
                apiFormat: "openai",
                enabled: true,
                models: ["official-depth"],
                modelProfiles: [
                    {
                        model: "official-depth",
                        capability: "" as unknown as "video",
                        mediaCapabilitiesVersion: "v1",
                        mediaCapabilities: { video: { operations: ["depth_capture"], options: [], referenceKinds: ["video"], maxOutputs: 1 } },
                    },
                ],
            },
            {
                id: "custom-depth",
                name: "自建深度服务",
                baseUrl: "https://depth.example.com/v1",
                apiKey: "k1",
                apiFormat: "openai",
                enabled: true,
                models: ["depth-anything-v2"],
                modelProfiles: [
                    {
                        model: "depth-anything-v2",
                        capability: "" as unknown as "video",
                        mediaProtocolVersion: "managed-media-v1",
                        mediaCapabilitiesVersion: "v1",
                        mediaCapabilities: { video: { operations: ["depth_capture"], options: [], referenceKinds: ["video"], maxOutputs: 1 } },
                    },
                ],
            },
        ]);
        const ready = listReadyCloudDepthCaptureTools(config, () => true);
        expect(ready.map((item) => item.modelOption)).toEqual(["beeftv::official-depth", "custom-depth::depth-anything-v2"]);
        const preferred = findCloudDepthCaptureTool(config, () => true, "custom-depth::depth-anything-v2");
        expect(preferred?.modelOption).toBe("custom-depth::depth-anything-v2");
    });

    it("preserves audio.transcriptions and inputModalities from custom /v1/models and exposes custom ASR & multimodal review models", () => {
        const channel: ModelChannel = {
            id: "groq-compat",
            name: "Groq & Omni",
            baseUrl: "https://api.example.com/v1",
            apiKey: "k-custom",
            apiFormat: "openai",
            enabled: true,
            models: ["whisper-large-v3", "omni-vl-custom"],
        };
        const profiles = mergeFetchedChannelModelProfiles(channel, [
            { id: "whisper-large-v3", displayName: "Whisper Large V3", supportedEndpointTypes: ["audio.transcriptions"] },
            { id: "omni-vl-custom", displayName: "Omni VL Custom", modelType: "text", inputModalities: ["text", "image", "video", "audio"] },
        ]);

        const asrProfile = profiles.find((p) => p.model === "whisper-large-v3");
        expect(asrProfile?.supportedEndpointTypes).toEqual(["audio.transcriptions"]);
        expect(asrProfile?.capability).toBe("" as unknown as "audio");

        const vlProfile = profiles.find((p) => p.model === "omni-vl-custom");
        expect(vlProfile?.inputModalities).toEqual(["text", "image", "video", "audio"]);

        const config = makeBaseConfig([{ ...channel, modelProfiles: profiles }]);
        const customAsr = listCustomTranscriptionModels(config, []);
        expect(customAsr).toEqual([{ value: "groq-compat::whisper-large-v3", label: "Groq & Omni · Whisper Large V3", provider: "groq-compat" }]);
        expect(describeTranscriptionMode({ model: "groq-compat::whisper-large-v3", modelsCount: 1, localWhisperConfigured: false, surface: "timeline" })).toContain("自定义渠道");

        const reviewOptions = mediaReviewModelOptions(config);
        expect(reviewOptions).toContain("groq-compat::omni-vl-custom");
    });

    it("preserves inputModalities, supportedEndpointTypes, and custom managed-media-v1 image models through sanitizeChannelModelCatalogItem and serviceModelProfile", () => {
        const sanitizedImage = sanitizeChannelModelCatalogItem({
            id: "my-image-pro",
            displayName: "My Image Pro",
            modelType: "image",
            mediaProtocolVersion: "managed-media-v1",
            mediaCapabilitiesVersion: "v1",
            mediaCapabilities: {
                image: {
                    operations: ["generate", "edit"],
                    reference_kinds: ["image"],
                    options: ["size", "quality", "output_format"],
                    max_outputs: 4,
                },
            },
        });
        expect(sanitizedImage?.mediaProtocolVersion).toBe("managed-media-v1");
        expect(sanitizedImage?.mediaCapabilities?.image?.operations).toEqual(["generate", "edit"]);

        const sanitizedOmni = sanitizeChannelModelCatalogItem({
            id: "my-omni-vl",
            modelType: "text",
            inputModalities: ["text", "image", "video", "audio"],
        });
        expect(sanitizedOmni?.inputModalities).toEqual(["text", "image", "video", "audio"]);

        const sanitizedAsr = sanitizeChannelModelCatalogItem({
            id: "paraformer-v2",
            supportedEndpointTypes: ["audio.transcriptions"],
        });
        expect(sanitizedAsr?.supportedEndpointTypes).toEqual(["audio.transcriptions"]);

        const channel: ModelChannel = {
            id: "byok-suite",
            name: "BYOK Suite",
            baseUrl: "https://suite.example.com/v1",
            apiKey: "k-suite",
            apiFormat: "openai",
            enabled: true,
            models: ["my-image-pro", "my-omni-vl", "paraformer-v2"],
        };
        const merged = mergeFetchedChannelModelProfiles(channel, [sanitizedImage!, sanitizedOmni!, sanitizedAsr!]);
        const imgProfile = merged.find((p) => p.model === "my-image-pro");
        expect(imgProfile?.capability).toBe("image");
        expect(imgProfile?.mediaProtocolVersion).toBe("managed-media-v1");
        expect(imgProfile?.mediaCapabilities?.image?.operations).toEqual(["generate", "edit"]);

        // Wizard save helper must retain supportedEndpointTypes, inputModalities, and mediaProtocolVersion.
        const savedAsr = serviceModelProfile(channel, sanitizedAsr!, []);
        expect(savedAsr.supportedEndpointTypes).toEqual(["audio.transcriptions"]);
        const savedOmni = serviceModelProfile(channel, sanitizedOmni!, []);
        expect(savedOmni.inputModalities).toEqual(["text", "image", "video", "audio"]);
        const savedImg = serviceModelProfile(channel, sanitizedImage!, []);
        expect(savedImg.mediaProtocolVersion).toBe("managed-media-v1");

        // Manual user audio.transcriptions toggle must survive subsequent catalog refresh.
        const manualChannel: ModelChannel = {
            ...channel,
            modelProfiles: [
                { model: "paraformer-v2", capability: "audio", protocol: "openai-audio", supportedEndpointTypes: ["audio.transcriptions"] },
            ],
        };
        const refreshed = mergeFetchedChannelModelProfiles(manualChannel, [
            { id: "paraformer-v2", modelType: "audio", supportedEndpointTypes: ["audio.speech"] },
        ]);
        expect(refreshed.find((p) => p.model === "paraformer-v2")?.supportedEndpointTypes).toEqual(["audio.transcriptions"]);

        // Channels missing apiKey (without authType=none) must be excluded from custom ASR picker.
        const noKeyConfig = makeBaseConfig([{ ...channel, apiKey: "", modelProfiles: merged }]);
        expect(listCustomTranscriptionModels(noKeyConfig, [])).toEqual([]);

        // Dedicated video tools (subtitle_erase / depth_capture) must not pollute Video Reverse Prompt target model options.
        const dedicatedVideoToolConfig = makeBaseConfig([
            {
                id: "byok-tools",
                name: "BYOK Tools",
                baseUrl: "https://tools.example.com/v1",
                apiKey: "k-tools",
                apiFormat: "openai",
                enabled: true,
                models: ["my-video-tools-v1", "my-video-gen-v1"],
                modelProfiles: [
                    {
                        model: "my-video-tools-v1",
                        capability: "video",
                        mediaProtocolVersion: "managed-media-v1",
                        mediaCapabilitiesVersion: "v1",
                        mediaCapabilities: { video: { operations: ["subtitle_erase", "depth_capture"], options: [], referenceKinds: ["video"], maxOutputs: 1 } },
                    },
                    {
                        model: "my-video-gen-v1",
                        capability: "video",
                        protocol: "video-generations-json",
                    },
                ],
            },
        ]);
        const targetModels = buildReverseTargetModelOptions(dedicatedVideoToolConfig).filter((o) => o.configured).map((o) => o.label);
        expect(targetModels).toEqual(["my-video-gen-v1"]);
    });
});
