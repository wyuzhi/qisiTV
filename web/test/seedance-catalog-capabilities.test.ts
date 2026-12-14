import { expect, test } from "bun:test";
import axios from "axios";

import { applyFetchedChannelModelCatalog, mergeFetchedChannelModelProfiles, sanitizeChannelModelCatalogItem } from "../src/lib/channel-model-catalog";
import { modelCapabilityConfigFor, sanitizeServerVideoCapability, type VideoCapabilityConfig } from "../src/lib/model-capabilities";
import { mergeManagedBeefTVCatalog } from "../src/pages/settings/channel-settings-pane";
import { modelCompatibilityError } from "../src/lib/model-selection";
import { fetchChannelModels } from "../src/services/api/image-models";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "../src/stores/use-config-store";

function sampleVideo(maxVideos: number, maxAudios: number): VideoCapabilityConfig {
    return {
        references: {
            promptMaxChars: 8000,
            minImages: 0,
            maxImages: 9,
            maxImageBytes: 1,
            maxVideos,
            maxVideoBytes: 1,
            maxVideoDurationSeconds: 15,
            maxAudios,
            maxAudioBytes: 1,
            maxAudioDurationSeconds: 15,
        },
        duration: { selection: "range", min: 1, max: 15, step: 1, default: 6 },
        ratios: ["16:9"],
        defaultRatio: "16:9",
        resolutions: ["720p"],
        defaultResolution: "720p",
        generateAudio: { supported: true, default: true },
        watermark: { supported: false, default: false },
        operations: ["text_to_video", "image_to_video", "reference_to_video"],
        defaultOperation: "text_to_video",
    };
}

function legacyZeroVideo(model: string) {
    const capabilityConfig = {
        version: 1,
        video: {
            ...sampleVideo(0, 0),
            operations: ["text_to_video", "image_to_video"],
            defaultOperation: "text_to_video",
            references: {
                ...sampleVideo(0, 0).references,
                maxImages: 9,
                maxVideos: 0,
                maxAudios: 0,
                maxVideoBytes: 200 * 1024 * 1024,
                maxAudioBytes: 15 * 1024 * 1024,
                maxVideoDurationSeconds: 0,
                maxAudioDurationSeconds: 0,
            },
        },
    };
    return createModelChannel({
        id: "beeftv",
        baseUrl: "https://beeftv.app",
        models: [model],
        modelProfiles: [{ model, capability: "video", protocol: "newapi", capabilityConfig }],
    });
}

test("fresh generic OpenAI catalog entries retain video quotes through refresh and reload", () => {
    const channel = createModelChannel({ id: "beeftv", baseUrl: "https://beeftv.app", models: ["seedance-2.0-fast"] });
    const catalog = ["seedance-2.0", "seedance-2.5", "seedance-2.0-fast"].map((id, index) => ({
        id,
        // Actual gateway shape: video contract and quote, no modelType.
        supportedEndpointTypes: ["openai"],
        videoCapabilities: sampleVideo(3, 3),
        videoCapabilitiesVersion: `catalog-${index}`,
        videoPricing: {
            currency: "CNY" as const,
            mode: "tokens" as const,
            rates: { "720p": { output: 69 + index, reference_video: 42 + index } },
            display_lines: [`720p：¥${69 + index} / 百万 Token`],
        },
    }));
    const refreshed = applyFetchedChannelModelCatalog(channel, { models: catalog.map((item) => item.id), catalog });
    const reloaded = normalizeConfigSnapshot(JSON.parse(JSON.stringify({ config: { ...defaultConfig, channels: [refreshed] } }))).config;
    for (const item of catalog) {
        const profile = reloaded.channels[0]!.modelProfiles!.find((profile) => profile.model === item.id)!;
        expect(profile.capability).toBe("video");
        expect(profile.protocol).toBe("openai-videos");
        expect(profile.videoPricing).toEqual(item.videoPricing);
        expect(profile.videoCapabilitiesVersion).toBe(item.videoCapabilitiesVersion);
        expect(modelCompatibilityError(reloaded, `beeftv::${item.id}`, { capability: "video", input: { textCount: 1, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 } })).toBe("");
    }
    const missingPrice = applyFetchedChannelModelCatalog(refreshed, { models: catalog.map((item) => item.id), catalog: catalog.map((item) => ({ ...item, videoPricing: null })) });
    const cleared = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [missingPrice] } }).config;
    for (const item of catalog) {
        expect(cleared.channels[0]!.modelProfiles!.find((profile) => profile.model === item.id)?.videoPricing).toBeNull();
        expect(modelCompatibilityError(cleared, `beeftv::${item.id}`, { capability: "video" })).toBe("");
    }
});

test("generic endpoints and prices alone do not classify an unknown catalog model as video", () => {
    const channel = createModelChannel({ id: "beeftv", baseUrl: "https://beeftv.app", models: [] });
    expect(mergeFetchedChannelModelProfiles(channel, [{ id: "unknown-upstream-model", supportedEndpointTypes: ["openai"], videoPricing: { currency: "CNY", mode: "tokens", rates: { "720p": { output: 69, reference_video: 42 } } } }])).toEqual([]);
});

test("catalog import stores managed video capabilities and version", () => {
    const channel = createModelChannel({ id: "beeftv", baseUrl: "https://beeftv.app", models: ["seedance-2.0"] });
    const video = sampleVideo(2, 1);
    const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "seedance-2.0", modelType: "video", videoCapabilities: video, videoCapabilitiesVersion: "cap-v1" }]);
    expect(profiles[0]?.videoCapabilitiesVersion).toBe("cap-v1");
    expect(profiles[0]?.capabilityConfig?.video?.references.maxVideos).toBe(2);
    expect(profiles[0]?.capabilityConfig?.video?.references.maxAudios).toBe(1);
});

test("catalog zero prompt ceiling and UTF-16 limit survive import and reload", () => {
    const video = sampleVideo(0, 0);
    video.references.promptMaxChars = 0;
    video.references.promptMaxUtf16Units = 1000;
    const channel = createModelChannel({ id: "beeftv", baseUrl: "https://beeftv.app", models: ["gen4_turbo"] });
    const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "gen4_turbo", modelType: "video", videoCapabilities: video, videoCapabilitiesVersion: "utf16-v1" }]);
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [{ ...channel, modelProfiles: profiles }] } }).config;
    const references = modelCapabilityConfigFor(config, "beeftv::gen4_turbo").video!.references;
    expect(references.promptMaxChars).toBe(0);
    expect(references.promptMaxUtf16Units).toBe(1000);
});

test("refresh replaces managed capabilities and keeps the new version", () => {
    const channel = createModelChannel({
        id: "beeftv",
        baseUrl: "https://beeftv.app",
        models: ["seedance-2.0"],
        modelProfiles: [{ model: "seedance-2.0", capability: "video", protocol: "newapi", capabilityConfig: { version: 1, video: sampleVideo(3, 3) }, videoCapabilitiesVersion: "v1" }],
    });
    const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "seedance-2.0", modelType: "video", videoCapabilities: sampleVideo(0, 1), videoCapabilitiesVersion: "v2" }]);
    expect(profiles[0]?.videoCapabilitiesVersion).toBe("v2");
    expect(profiles[0]?.capabilityConfig?.video?.references.maxVideos).toBe(0);
    expect(profiles[0]?.capabilityConfig?.video?.references.maxAudios).toBe(1);
});

test("explicit zero limits stay zero for a server-sourced BeefTV capability", () => {
    const model = "seedance-2.0";
    const capabilityConfig = {
        version: 1,
        video: {
            ...sampleVideo(0, 0),
            operations: ["text_to_video", "image_to_video"],
            references: {
                ...sampleVideo(0, 0).references,
                maxImages: 9,
                maxVideoBytes: 200 * 1024 * 1024,
                maxAudioBytes: 15 * 1024 * 1024,
                maxVideoDurationSeconds: 0,
                maxAudioDurationSeconds: 0,
            },
        },
    };
    const channel = createModelChannel({
        id: "beeftv",
        baseUrl: "https://beeftv.app",
        models: [model],
        modelProfiles: [{ model, capability: "video", protocol: "newapi", capabilityConfig, videoCapabilitiesVersion: "cap-v1" }],
    });
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel] } }).config;
    const profile = config.channels[0]?.modelProfiles?.find((item) => item.model === model);
    expect(profile?.videoCapabilitiesVersion).toBe("cap-v1");
    expect(modelCapabilityConfigFor(config, `beeftv::${model}`).video!.references.maxVideos).toBe(0);
    expect(modelCapabilityConfigFor(config, `beeftv::${model}`).video!.references.maxAudios).toBe(0);
});

test("legacy BeefTV Seedance waits for a versioned server declaration", () => {
    const model = "seedance-2.0";
    const repaired = legacyZeroVideo(model);
    repaired.modelProfiles![0]!.capabilityConfig = {
        version: 1,
        video: {
            ...sampleVideo(3, 3),
            references: {
                ...sampleVideo(3, 3).references,
                maxImages: 9,
                maxVideos: 3,
                maxAudios: 3,
            },
        },
    };
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [repaired] } }).config;
    expect(config.channels[0]?.modelProfiles?.[0]?.videoCapabilitiesVersion).toBeUndefined();
    expect(modelCapabilityConfigFor(config, `beeftv::${model}`).videoCapabilitiesUnavailable).toBeUndefined();
    expect(modelCompatibilityError(config, `beeftv::${model}`, { capability: "video" })).toBe("");
});

test("invalid or missing catalog video does not clear a good sourced profile", () => {
    const channel = createModelChannel({
        id: "beeftv",
        baseUrl: "https://beeftv.app",
        models: ["seedance-2.0"],
        modelProfiles: [{ model: "seedance-2.0", capability: "video", protocol: "newapi", capabilityConfig: { version: 1, video: sampleVideo(2, 2) }, videoCapabilitiesVersion: "keep" }],
    });
    const overlay = { defaultParameters: { durationSeconds: "8" }, options: { durationSeconds: [{ value: "8" }] } };
    const invalid = mergeFetchedChannelModelProfiles(channel, [{ id: "seedance-2.0", modelType: "video", videoCapabilities: { operations: [] } as never, videoCapabilitiesVersion: "bad", ...overlay }]);
    expect(invalid[0]?.videoCapabilitiesVersion).toBe("keep");
    expect(invalid[0]?.capabilityConfig?.video?.references.maxVideos).toBe(2);
    expect(invalid[0]?.capabilityConfig?.video?.duration).toEqual(sampleVideo(2, 2).duration);
    const missing = mergeFetchedChannelModelProfiles(channel, [{ id: "seedance-2.0", modelType: "video", ...overlay }]);
    expect(missing[0]?.videoCapabilitiesVersion).toBe("keep");
    expect(missing[0]?.capabilityConfig?.video?.references.maxVideos).toBe(2);
    expect(missing[0]?.capabilityConfig?.video?.duration).toEqual(sampleVideo(2, 2).duration);
});

test("custom channels adopt only server-declared versioned video capabilities", () => {
    const capabilityConfig = { version: 1, video: sampleVideo(1, 0) };
    const channel = createModelChannel({
        id: "custom",
        baseUrl: "https://example.com",
        models: ["seedance-2.0"],
        modelProfiles: [{ model: "seedance-2.0", capability: "video", protocol: "newapi", capabilityConfig }],
    });
    const declared = mergeFetchedChannelModelProfiles(channel, [{ id: "seedance-2.0", modelType: "video", videoCapabilities: sampleVideo(9, 9), videoCapabilitiesVersion: "gw-v2" }]);
    expect(declared[0]?.videoCapabilitiesVersion).toBe("gw-v2");
    expect(declared[0]?.capabilityConfig?.video?.references.maxVideos).toBe(9);
    expect(declared[0]?.capabilityConfig?.video?.references.maxAudios).toBe(9);

    const undeclared = mergeFetchedChannelModelProfiles(channel, [{ id: "seedance-2.0", modelType: "video", videoCapabilities: sampleVideo(9, 9) }]);
    expect(undeclared[0]?.videoCapabilitiesVersion).toBeUndefined();
    expect(undeclared[0]?.capabilityConfig?.video?.references.maxVideos).toBe(1);
    expect(undeclared[0]?.capabilityConfig?.video?.references.maxAudios).toBe(0);
});

test("mergeManagedBeefTVCatalog copies sourced capabilities from the backend snapshot", () => {
    const current = { ...defaultConfig, channels: [createModelChannel({ id: "beeftv", pinned: true, models: ["stale"] })] };
    const server = {
        ...defaultConfig,
        channels: [
            createModelChannel({
                id: "beeftv",
                pinned: true,
                models: ["seedance-2.0"],
                modelProfiles: [{ model: "seedance-2.0", capability: "video", protocol: "newapi", capabilityConfig: { version: 1, video: sampleVideo(0, 0) }, videoCapabilitiesVersion: "from-server" }],
            }),
        ],
    };
    const merged = mergeManagedBeefTVCatalog(current, server);
    const profile = merged.channels.find((channel) => channel.id === "beeftv")?.modelProfiles?.[0];
    expect(profile?.videoCapabilitiesVersion).toBe("from-server");
    expect(profile?.capabilityConfig?.video?.references.maxVideos).toBe(0);
});

test("sanitizeServerVideoCapability rejects non-finite values and keeps omitted nested limits omitted", () => {
    expect(sanitizeServerVideoCapability(sampleVideo(0, 0))?.references.maxVideos).toBe(0);
    expect(sanitizeServerVideoCapability({ ...sampleVideo(3, 1), references: { maxVideos: Number.POSITIVE_INFINITY } })).toBeNull();
    const partial = sanitizeServerVideoCapability({
        references: { maxVideos: 0 },
        duration: { selection: "enum", values: [5], default: 5 },
        ratios: ["16:9"],
        defaultRatio: "16:9",
        resolutions: [],
        defaultResolution: "",
        generateAudio: { supported: false, default: false },
        watermark: { supported: false, default: false },
        operations: ["text_to_video"],
        defaultOperation: "text_to_video",
    });
    expect(partial?.references.maxVideos).toBe(0);
    expect(partial?.references.maxAudios).toBeUndefined();
});

test("native Ark Seedance 2.x uses the documented 407696 pixel floor from backend capabilityConfig", () => {
    const capabilityConfig = {
        version: 1,
        video: {
            ...sampleVideo(3, 3),
            references: {
                ...sampleVideo(3, 3).references,
                minVideoPixels: 407696,
                maxVideoPixels: 927408,
                minVideoDurationSeconds: 2,
            },
        },
    };
    const profile = modelCapabilityConfigFor(
        { channels: [{ id: "ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", models: ["seedance-2.0"], modelProfiles: [{ model: "seedance-2.0", protocol: "volcengine-ark-video", capabilityConfig }] }] },
        "ark::seedance-2.0",
    ).video!;
    expect(profile.references.minVideoPixels).toBe(407696);
    const video = (width: number, height: number) => ({ id: "vid", name: "视频", type: "video/mp4", url: "https://example.com/v.mp4", width, height, durationMs: 3000, bytes: 1 });
});

test("custom pixel restrictions stay in place for non-Ark channels", () => {
    const capabilityConfig = { version: 1, video: { ...sampleVideo(3, 3), references: { ...sampleVideo(3, 3).references, minVideoPixels: 500000, maxVideoPixels: 8295044, minVideoDurationSeconds: 2 } } };
    const profile = modelCapabilityConfigFor(
        { channels: [{ id: "custom", baseUrl: "https://example.com", models: ["seedance-2.0"], modelProfiles: [{ model: "seedance-2.0", protocol: "newapi", capabilityConfig }] }] },
        "custom::seedance-2.0",
    ).video!;
    expect(profile.references.minVideoPixels).toBe(500000);
    const video = (width: number, height: number) => ({ id: "vid", name: "视频", type: "video/mp4", url: "https://example.com/v.mp4", width, height, durationMs: 3000, bytes: 1 });
});

test("direct OpenAI catalog fetch keeps BeefTV video capability fields", async () => {
    const original = axios.request;
    axios.request = (async () => ({
        data: {
            data: [
                {
                    id: "seedance-2.0",
                    display_name: "Seedance",
                    model_type: "video",
                    supported_endpoint_types: ["openai-video"],
                    video_capabilities: sampleVideo(0, 0),
                    video_capabilities_version: "wire-v1",
                },
            ],
        },
    })) as typeof axios.request;
    try {
        const result = await fetchChannelModels(createModelChannel({ baseUrl: "https://provider.example", apiKey: "synthetic-test-key", models: [] }));
        const item = sanitizeChannelModelCatalogItem(result.catalog[0]);
        expect(item?.videoCapabilitiesVersion).toBe("wire-v1");
        expect(item?.videoCapabilities?.references.maxVideos).toBe(0);
    } finally {
        axios.request = original;
    }
});

test("Auto duration survives shared normalization and config hydration", async () => {
    const { normalizeVideoDuration } = await import("../src/lib/video-generation-options");
    const { videoSecondsLabel } = await import("../src/components/video-settings-panel");
    expect(normalizeVideoDuration(-1)).toBe("-1");
    expect(videoSecondsLabel("-1")).toBe("自动");
    expect(normalizeConfigSnapshot({ config: { ...defaultConfig, videoSeconds: "-1" } }).config.videoSeconds).toBe("-1");
});

test("Auto duration reaches canvas model selection and final generation unchanged", async () => {
    const { buildGenerationConfig } = await import("../src/lib/canvas/canvas-project-generation");
    const video = sampleVideo(3, 3);
    video.duration = { selection: "enum", values: [-1, 4, 5], default: 4 };
    const channel = legacyZeroVideo("seedance-2.0");
    channel.modelProfiles = mergeFetchedChannelModelProfiles(channel, [{
        id: "seedance-2.0", modelType: "video",
        videoCapabilities: video, videoCapabilitiesVersion: "auto-v1",
    }]);
    const model = "beeftv::seedance-2.0";
    const config = { ...defaultConfig, channels: [channel], models: [model], videoModels: [model], model, videoModel: model, videoSeconds: "-1", size: "16:9", vquality: "720" };
    const { CanvasNodeType } = await import("../src/types/canvas");
    const result = buildGenerationConfig(config, { id: "auto", type: CanvasNodeType.Video, title: "Auto", position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { model, seconds: "-1" } }, "video");
    expect(result.model).toBe(model);
    expect(result.videoSeconds).toBe("-1");
});

test("Seedance 2.5 exposes draft and draft_to_final across managed and BYOK Ark channels", async () => {
    const { buildVideoGenerationMetadata } = await import("../src/lib/canvas/canvas-project-generation");
    const { CanvasNodeType } = await import("../src/types/canvas");
    const profile = modelCapabilityConfigFor(
        {
            channels: [
                {
                    id: "ark",
                    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
                    models: ["doubao-seedance-2-5-260628"],
                    modelProfiles: [{ model: "doubao-seedance-2-5-260628", protocol: "volcengine-ark-video" }],
                },
            ],
        },
        "ark::doubao-seedance-2-5-260628",
    ).video!;
    expect(profile.draft).toEqual({ supported: true, default: false });
    expect(profile.returnLastFrame).toEqual({ supported: true, default: false });
    expect(profile.operations).toContain("draft_to_final");
    expect(profile.operations).toContain("inpaint");
    expect(profile.operations).toContain("extend");

    const metadata = buildVideoGenerationMetadata({
        id: "final-node",
        type: CanvasNodeType.Video,
        title: "Final",
        position: { x: 0, y: 0 },
        width: 100,
        height: 100,
        metadata: {
            returnLastFrame: "true",
            videoEditOperation: "draft_to_final",
            videoDraftTaskId: "cgt-draft-123",
        },
    });
    expect(metadata.returnLastFrame).toBe("true");
    expect(metadata.videoEditOperation).toBe("draft_to_final");
    expect(metadata.videoDraftTaskId).toBe("cgt-draft-123");
});

test("Seedance 2.5 exposes vendor-neutral business actions across all BYOK video protocols", () => {
    for (const protocol of [
        "volcengine-ark-video",
        "volcengine-ark-agent-plan-video",
        "newapi",
        "openai-videos",
        "newapi-channel-1",
        "newapi-channel-2",
        "video-generations-json",
        "seedance-videos-compatible",
        "full-video",
    ] as const) {
        const profile = modelCapabilityConfigFor(
            {
                channels: [
                    {
                        id: "byok",
                        baseUrl: "https://relay.example.com/v1",
                        models: ["seedance-2.5"],
                        modelProfiles: [{ model: "seedance-2.5", protocol }],
                    },
                ],
            },
            "byok::seedance-2.5",
        ).video!;
        expect(profile.draft).toEqual({ supported: true, default: false });
        expect(profile.returnLastFrame).toEqual({ supported: true, default: false });
        expect(profile.operations).toEqual(expect.arrayContaining(["reference_to_video", "audio_to_video", "draft_to_final", "inpaint", "extend"]));
        expect(profile.ratios).toContain("adaptive");
    }
});

test("Seedance 2.0 fast and mini cap default resolutions to 480p and 720p while standard 2.0 keeps 1080p", () => {
    const fast = modelCapabilityConfigFor(
        {
            channels: [
                {
                    id: "beeftv",
                    baseUrl: "https://beeftv.app",
                    models: ["seedance-2.0-fast", "seedance-2.0-mini", "seedance-2.0"],
                    modelProfiles: [
                        { model: "seedance-2.0-fast", protocol: "newapi" },
                        { model: "seedance-2.0-mini", protocol: "openai-videos" },
                        { model: "seedance-2.0", protocol: "newapi" },
                    ],
                },
            ],
        },
        "beeftv::seedance-2.0-fast",
    ).video!;
    const mini = modelCapabilityConfigFor(
        {
            channels: [
                {
                    id: "beeftv",
                    baseUrl: "https://beeftv.app",
                    models: ["seedance-2.0-mini"],
                    modelProfiles: [{ model: "seedance-2.0-mini", protocol: "openai-videos" }],
                },
            ],
        },
        "beeftv::seedance-2.0-mini",
    ).video!;
    const standard = modelCapabilityConfigFor(
        {
            channels: [
                {
                    id: "beeftv",
                    baseUrl: "https://beeftv.app",
                    models: ["seedance-2.0"],
                    modelProfiles: [{ model: "seedance-2.0", protocol: "newapi" }],
                },
            ],
        },
        "beeftv::seedance-2.0",
    ).video!;
    expect(fast.resolutions).toEqual(["480p", "720p"]);
    expect(mini.resolutions).toEqual(["480p", "720p"]);
    expect(fast.operations).toEqual(expect.arrayContaining(["reference_to_video", "inpaint", "replace_element", "style_transfer", "extend"]));
    expect(mini.operations).toEqual(expect.arrayContaining(["reference_to_video", "inpaint", "replace_element", "style_transfer", "extend"]));
    expect(fast.taskTypeConstraints).toBe(false);
    expect(mini.taskTypeConstraints).toBe(false);
    expect(standard.resolutions).toContain("1080p");
    expect(standard.taskTypeConstraints).toBe(false);
});

test("buildVideoGenerationMetadata strips stale frame roles in reference_to_video mode unless model is minimax-h3-max", async () => {
    const { buildVideoGenerationMetadata } = await import("../src/lib/canvas/canvas-project-generation");
    const { CanvasNodeType } = await import("../src/types/canvas");
    const imageNodes = ["img-1", "img-2", "img-3", "img-4", "img-5"].map((id, index) => ({
        id,
        type: CanvasNodeType.Image,
        title: id,
        position: { x: index * 10, y: 0 },
        width: 100,
        height: 100,
    }));
    const seedanceMeta = buildVideoGenerationMetadata(
        {
            id: "vid-seedance",
            type: CanvasNodeType.Video,
            title: "Seedance Video",
            position: { x: 0, y: 100 },
            width: 100,
            height: 100,
            metadata: {
                model: "beeftv::seedance-2.0-fast",
                videoStartFrameNodeId: "img-1",
                videoEndFrameNodeId: "img-2",
            },
        },
        { referenceImages: imageNodes, referenceVideos: [], referenceAudios: [] },
    );
    expect(seedanceMeta.videoEditOperation).toBe("reference_to_video");
    expect(seedanceMeta.videoStartFrameNodeId).toBeUndefined();
    expect(seedanceMeta.videoEndFrameNodeId).toBeUndefined();

    const h3MaxMeta = buildVideoGenerationMetadata(
        {
            id: "vid-h3max",
            type: CanvasNodeType.Video,
            title: "H3 Max Video",
            position: { x: 0, y: 100 },
            width: 100,
            height: 100,
            metadata: {
                model: "beeftv::minimax-h3-max",
                videoEditOperation: "reference_to_video",
                videoStartFrameNodeId: "img-1",
                videoEndFrameNodeId: "img-2",
                videoMiddleFrameNodeId: "img-3",
                videoMiddleFrameTime: "2.5",
            },
        },
        { referenceImages: imageNodes, referenceVideos: [], referenceAudios: [] },
    );
    expect(h3MaxMeta.videoEditOperation).toBe("reference_to_video");
    expect(h3MaxMeta.videoStartFrameNodeId).toBe("img-1");
    expect(h3MaxMeta.videoEndFrameNodeId).toBe("img-2");
    expect(h3MaxMeta.videoMiddleFrameNodeId).toBe("img-3");
    expect(h3MaxMeta.videoMiddleFrameTime).toBe("2.5");
});
