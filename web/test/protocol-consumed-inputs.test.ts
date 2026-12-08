import { afterEach, describe, expect, test } from "bun:test";
import { resolveVideoReferenceCapabilities } from "@/lib/canvas/video-reference-mode";
import { defaultModelCapabilityConfig, modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { getRuntimeProtocolDefinitionsVersion, setRuntimeProtocolDefinitions, subscribeRuntimeProtocolDefinitions, type ModelProtocolDefinition } from "@/lib/model-protocols";

afterEach(() => {
    setRuntimeProtocolDefinitions([]);
});

describe("protocol AST consumedInputs capability intersection", () => {
    test("flat seedance-videos-compatible protocol disables endFrame and watermark while preferring reference mode", () => {
        const protocols: ModelProtocolDefinition[] = [
            {
                value: "seedance-videos-compatible",
                label: "Seedance Compatible /videos",
                capability: "video",
                create: "POST /v1/videos",
                contentType: "application/json",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: true,
                    imageRoles: false,
                    firstFrame: false,
                    lastFrame: false,
                    videos: true,
                    audios: true,
                    duration: true,
                    aspectRatio: true,
                    resolution: true,
                    generateAudio: true,
                    watermark: false,
                    draft: true,
                    returnLastFrame: true,
                },
            },
        ];

        const baseline = defaultModelCapabilityConfig("seedance-videos-compatible", "seedance-2.5");
        const config = defaultModelCapabilityConfig("seedance-videos-compatible", "seedance-2.5", protocols);
        expect(config.video?.generateAudio.supported).toBe(baseline.video?.generateAudio.supported);
        expect(config.video?.watermark.supported).toBe(false);
        expect(config.video?.preferReferenceMode).toBe(true);
        expect(config.video?.middleFrame).toBe(false);
        expect(config.video?.draft?.supported).toBe(true);

        const refCaps = resolveVideoReferenceCapabilities("custom::seedance-2.5", config.video, false, false);
        expect(refCaps.endFrameSupported).toBe(false);
        expect(refCaps.maxFrameImages).toBe(1);
    });

    test("kling-video real analyzer output (multiImage=false, firstFrame=true, lastFrame=true) preserves 2-frame start+end support", () => {
        setRuntimeProtocolDefinitions([
            {
                value: "kling-video",
                label: "Kling Video",
                capability: "video",
                create: "POST /v1/videos/text2video",
                contentType: "application/json",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: false,
                    imageRoles: true,
                    firstFrame: true,
                    lastFrame: true,
                    videos: false,
                    audios: false,
                    duration: true,
                    aspectRatio: true,
                    resolution: false,
                    generateAudio: false,
                    watermark: false,
                    draft: true,
                    returnLastFrame: true,
                },
            },
        ]);

        const aiConfig = {
            channels: [
                {
                    id: "my-kling",
                    baseUrl: "https://api.klingai.com",
                    models: ["kling-v2-master"],
                    modelProfiles: [{ model: "kling-v2-master", capability: "video", protocol: "kling-video" }],
                },
            ],
        };

        const video = modelCapabilityConfigFor(aiConfig, "my-kling::kling-v2-master").video!;
        expect(video.references.maxImages).toBe(2);
        expect(video.references.maxVideos).toBe(0);
        expect(video.references.maxAudios).toBe(0);
        expect(video.generateAudio.supported).toBe(false);
        expect(video.watermark.supported).toBe(false);
        const refCaps = resolveVideoReferenceCapabilities("my-kling::kling-v2-master", video, false, false);
        expect(refCaps.endFrameSupported).toBe(true);
        expect(refCaps.maxFrameImages).toBe(2);
    });

    test("persisted auto-saved BYOK capabilityConfig is constrained while managed BeefTV gateway is never clamped by declarative openai-videos", () => {
        const legacySavedSeedance = defaultModelCapabilityConfig("seedance-videos-compatible", "seedance-2.5");
        legacySavedSeedance.video!.watermark = { supported: true, default: false };

        setRuntimeProtocolDefinitions([
            {
                value: "seedance-videos-compatible",
                label: "Seedance Compatible /videos",
                capability: "video",
                create: "POST /v1/videos",
                contentType: "application/json",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: true,
                    imageRoles: false,
                    firstFrame: false,
                    lastFrame: false,
                    videos: true,
                    audios: true,
                    duration: true,
                    aspectRatio: true,
                    resolution: true,
                    generateAudio: true,
                    watermark: false,
                    draft: true,
                    returnLastFrame: true,
                },
            },
            {
                value: "newapi",
                aliases: ["openai-video", "openai-videos"],
                label: "OpenAI Videos",
                capability: "video",
                create: "POST /v1/videos",
                contentType: "multipart/form-data",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: false,
                    imageRoles: false,
                    firstFrame: false,
                    lastFrame: false,
                    videos: false,
                    audios: false,
                    duration: true,
                    aspectRatio: true,
                    resolution: true,
                    generateAudio: true,
                    watermark: false,
                    draft: false,
                    returnLastFrame: false,
                },
            },
        ]);

        // Pre-existing saved auto BYOK profile must still be constrained at read time (using real seedance-videos-compatible flags).
        const byokAuto = modelCapabilityConfigFor(
            {
                channels: [
                    {
                        id: "legacy-byok",
                        baseUrl: "https://relay.example.com/v1",
                        models: ["seedance-2.5"],
                        modelProfiles: [
                            {
                                model: "seedance-2.5",
                                capability: "video",
                                protocol: "seedance-videos-compatible",
                                capabilityConfig: legacySavedSeedance,
                            },
                        ],
                    },
                ],
            },
            "legacy-byok::seedance-2.5",
        ).video!;
        expect(byokAuto.watermark.supported).toBe(false);
        expect(byokAuto.preferReferenceMode).toBe(true);
        expect(byokAuto.references.maxVideos).toBeGreaterThan(0);
        expect(resolveVideoReferenceCapabilities("legacy-byok::seedance-2.5", byokAuto, false, false).endFrameSupported).toBe(false);

        // Explicit BYOK openai-videos multipart prunes draft/returnLastFrame/inpaint/extend/audio_to_video and clamps maxImages to 1.
        const byokOpenAIVideos = modelCapabilityConfigFor(
            {
                channels: [
                    {
                        id: "custom-sora",
                        baseUrl: "https://relay.example.com/v1",
                        models: ["seedance-2.5"],
                        modelProfiles: [{ model: "seedance-2.5", capability: "video", protocol: "newapi" }],
                    },
                ],
            },
            "custom-sora::seedance-2.5",
        ).video!;
        expect(byokOpenAIVideos.references.maxImages).toBe(1);
        expect(byokOpenAIVideos.references.maxVideos).toBe(0);
        expect(byokOpenAIVideos.draft?.supported).toBe(false);
        expect(byokOpenAIVideos.returnLastFrame?.supported).toBe(false);
        expect(byokOpenAIVideos.operations).not.toContain("draft_to_final");
        expect(byokOpenAIVideos.operations).not.toContain("inpaint");
        expect(byokOpenAIVideos.operations).not.toContain("extend");
        expect(byokOpenAIVideos.operations).not.toContain("audio_to_video");

        // Official managed BeefTV channel using protocol="newapi" must keep full managed Seedance 2.5 capabilities.
        const managedBeefTV = modelCapabilityConfigFor(
            {
                channels: [
                    {
                        id: "beeftv",
                        baseUrl: "https://beeftv.cn/v1",
                        credentialRef: "beeftv",
                        models: ["seedance-2.5"],
                        modelProfiles: [{ model: "seedance-2.5", capability: "video", protocol: "newapi" }],
                    },
                ],
            },
            "beeftv::seedance-2.5",
        ).video!;
        expect(managedBeefTV.references.maxImages).toBeGreaterThan(1);
        expect(managedBeefTV.references.maxVideos).toBeGreaterThan(0);
        expect(managedBeefTV.references.maxAudios).toBeGreaterThan(0);
        expect(managedBeefTV.draft?.supported).toBe(true);
        expect(resolveVideoReferenceCapabilities("beeftv::seedance-2.5", managedBeefTV, false, true).endFrameSupported).toBe(true);

        // Same rule holds when saved protocol uses the runtime alias "openai-videos".
        const byokAlias = modelCapabilityConfigFor(
            {
                channels: [
                    {
                        id: "custom-sora-alias",
                        baseUrl: "https://relay.example.com/v1",
                        models: ["seedance-2.5"],
                        modelProfiles: [{ model: "seedance-2.5", capability: "video", protocol: "openai-videos" }],
                    },
                ],
            },
            "custom-sora-alias::seedance-2.5",
        ).video!;
        expect(byokAlias.references.maxImages).toBe(1);
        expect(byokAlias.references.maxVideos).toBe(0);

        const managedAlias = modelCapabilityConfigFor(
            {
                channels: [
                    {
                        id: "beeftv",
                        baseUrl: "https://beeftv.cn/v1",
                        credentialRef: "beeftv",
                        models: ["seedance-2.5"],
                        modelProfiles: [{ model: "seedance-2.5", capability: "video", protocol: "openai-videos" }],
                    },
                ],
            },
            "beeftv::seedance-2.5",
        ).video!;
        expect(managedAlias.references.maxImages).toBeGreaterThan(1);
        expect(managedAlias.references.maxVideos).toBeGreaterThan(0);
    });

    test("pure T2V model does not receive illegal operationReferences.image_to_video", () => {
        const protocols: ModelProtocolDefinition[] = [
            {
                value: "dashscope-wan-video",
                label: "DashScope Wan Video",
                capability: "video",
                create: "POST /api/v1/services/aigc/video-generation/video-synthesis",
                contentType: "application/json",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: false,
                    lastFrame: false,
                    duration: true,
                },
            },
        ];

        const t2v = defaultModelCapabilityConfig("dashscope-wan-video", "wan2.1-t2v-turbo", protocols).video!;
        expect(t2v.operations).not.toContain("image_to_video");
        expect(t2v.operationReferences?.image_to_video).toBeUndefined();
        expect(t2v.references.maxImages).toBe(0);
    });

    test("image protocols preserve multiImage multipart, mask, and seedream maxOutputs while clamping unsupported options", () => {
        setRuntimeProtocolDefinitions([
            {
                value: "openai-image",
                label: "OpenAI Images",
                capability: "image",
                create: "POST /v1/images/generations",
                contentType: "multipart/form-data",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: true,
                    mask: true,
                    imageCount: true,
                    quality: true,
                    transparentBackground: true,
                    outputFormat: true,
                },
            },
            {
                value: "volcengine-ark-image",
                label: "Volcengine Ark Seedream",
                capability: "image",
                create: "POST /api/v3/images/generations",
                contentType: "application/json",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: true,
                    mask: false,
                    imageCount: true,
                    aspectRatio: true,
                    outputFormat: true,
                },
            },
            {
                value: "dashscope-qwen-image",
                label: "DashScope Qwen Image",
                capability: "image",
                create: "POST /api/v1/services/aigc/image-generation/generation",
                contentType: "application/json",
                media: "test",
                enabled: true,
                consumedInputs: {
                    model: true,
                    prompt: true,
                    images: true,
                    multiImage: true,
                    mask: false,
                    imageCount: true,
                    aspectRatio: true,
                    quality: false,
                    transparentBackground: false,
                    outputFormat: false,
                },
            },
        ]);

        const openaiImg = defaultModelCapabilityConfig("openai-image", "gpt-image-1.5").image!;
        expect(openaiImg.references.maxImages).toBeGreaterThan(1);
        expect(openaiImg.references.maskSupported).toBe(true);

        const seedreamImg = defaultModelCapabilityConfig("volcengine-ark-image", "doubao-seedream-4-5").image!;
        expect(seedreamImg.maxOutputs).toBeGreaterThan(1);
        expect(seedreamImg.references.maskSupported).toBe(false);

        const qwenImg = defaultModelCapabilityConfig("dashscope-qwen-image", "qwen-image-2.0").image!;
        expect(qwenImg.references.maskSupported).toBe(false);
        expect(qwenImg.quality.supported).toBe(false);
        expect(qwenImg.transparentBackground.supported).toBe(false);
        expect(qwenImg.outputFormat.supported).toBe(false);
    });

    test("runtime protocol definitions notify reactive subscribers on catalog update", () => {
        const before = getRuntimeProtocolDefinitionsVersion();
        let notified = 0;
        const unsubscribe = subscribeRuntimeProtocolDefinitions(() => {
            notified += 1;
        });
        setRuntimeProtocolDefinitions([
            {
                value: "custom-video",
                label: "Custom Video",
                capability: "video",
                create: "POST /v1/videos",
                contentType: "application/json",
                media: "test",
                enabled: true,
            },
        ]);
        expect(getRuntimeProtocolDefinitionsVersion()).toBe(before + 1);
        expect(notified).toBe(1);
        unsubscribe();
    });

    test("module providers without consumedInputs keep fallback capabilities unconstrained", () => {
        const protocols: ModelProtocolDefinition[] = [
            {
                value: "custom-js-provider",
                label: "Custom JS Provider",
                capability: "image",
                create: "",
                contentType: "application/json",
                media: "test",
                enabled: true,
                module: true,
            },
        ];

        const baseline = defaultModelCapabilityConfig("custom-js-provider", "my-img");
        const withModule = defaultModelCapabilityConfig("custom-js-provider", "my-img", protocols);
        expect(withModule.image).toEqual(baseline.image);
    });
});
