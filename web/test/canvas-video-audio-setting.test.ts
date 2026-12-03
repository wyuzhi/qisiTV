import { describe, expect, test } from "bun:test";
import { buildGenerationConfig, preferredMediaGeneratorMetadata, videoModelSelectionPatch } from "../src/lib/canvas/canvas-generation-config";
import { inferVideoHasAudio } from "../src/lib/canvas/canvas-media-preview";
import { mediaResultMetadata, normalizeCanvasMediaNodeSemantics } from "../src/lib/canvas/canvas-node-semantics";
import { normalizeVideoBoolean, parseVideoBoolean } from "../src/lib/video-generation-options";
import { resolveModelGenerationDefaults } from "../src/lib/model-selection";
import { defaultModelCapabilityConfig } from "../src/lib/model-capabilities";
import { defaultConfig, normalizeConfigSnapshot } from "../src/stores/use-config-store";
import { useCreationPreferencesStore } from "../src/stores/use-creation-preferences-store";
import { useWorkspaceSettingsStore } from "../src/stores/use-workspace-settings-store";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata } from "../src/types/canvas";

// Exercise JSON at the boundary, where the static string annotation cannot protect us.
function metadata(value: unknown): CanvasNodeMetadata {
    return JSON.parse(JSON.stringify({ generateAudio: value, content: "https://example.test/video.mp4" }));
}

describe("video audio setting at JSON boundaries", () => {
    test("remembered ratio is omitted when the selected model exposes no ratio options", () => {
        const previous = useCreationPreferencesStore.getState().preferences;
        try {
            useCreationPreferencesStore.setState({ preferences: { video: { ratio: "9:16" } } });
            const capabilityConfig = defaultModelCapabilityConfig("gemini-veo");
            capabilityConfig.video!.ratios = [];
            capabilityConfig.video!.defaultRatio = "";
            const config = normalizeConfigSnapshot({ config: {
                ...defaultConfig,
                videoModel: "custom::veo-no-ratio",
                channels: [{ id: "custom", name: "Custom", baseUrl: "https://example.test", apiKey: "fixture", apiFormat: "openai", models: ["veo-no-ratio"], modelProfiles: [{ model: "veo-no-ratio", capability: "video", protocol: "gemini-veo", capabilityConfig }] }],
            } }).config;
            expect(preferredMediaGeneratorMetadata(config, "video")).not.toHaveProperty("size");
        } finally {
            useCreationPreferencesStore.setState({ preferences: previous });
        }
    });
    test("restoring persisted video switches preserves false before generation", () => {
        for (const value of [true, false, "true", "false"]) {
            const saved = JSON.parse(JSON.stringify({ config: { videoGenerateAudio: value, videoWatermark: value, videoArkPrivateAssetUpload: value } }));
            const restored = normalizeConfigSnapshot(saved).config;
            expect(restored.videoGenerateAudio).toBe(String(value));
            expect(restored.videoWatermark).toBe(String(value));
            expect(restored.videoArkPrivateAssetUpload).toBe(String(value));
        }
    });
    for (const [expected, values] of [
        [true, [true, "true", " TRUE ", "1", 1, "yes", "on", "enabled"]],
        [false, [false, "false", " FALSE ", "0", 0, "no", "off", "disabled"]],
    ] as const) {
        for (const value of values) {
            test(`plays persisted ${JSON.stringify(value)} without changing its meaning`, () => {
                const saved = metadata(value);
                expect(inferVideoHasAudio(saved)).toBe(expected);
                const node: CanvasNodeData = { id: "video", type: CanvasNodeType.Video, title: "video", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: saved };
                const normalized = normalizeCanvasMediaNodeSemantics(node);
                expect(normalized.metadata?.generateAudio).toBe(String(expected));
                expect(saved.generateAudio as unknown).toBe(value);
                expect(normalizeCanvasMediaNodeSemantics(normalized)).toBe(normalized);
                const reopened = JSON.parse(JSON.stringify(normalized));
                expect(inferVideoHasAudio(reopened.metadata)).toBe(expected);
                expect(mediaResultMetadata("generated", saved).generateAudio).toBe(String(expected));
            });
        }
    }

    test("unknown values do not crash or falsely disable audio", () => {
        for (const value of [null, undefined, {}, [], ["false"], 2, "", "unknown"]) {
            expect(parseVideoBoolean(value)).toBeUndefined();
            expect(normalizeVideoBoolean(value)).toBeUndefined();
            expect(inferVideoHasAudio(metadata(value))).toBeUndefined();
        }
    });

    test("observed audio tracks take precedence over generation settings", () => {
        expect(inferVideoHasAudio({ ...metadata(false), hasAudio: true })).toBe(true);
        expect(inferVideoHasAudio({ ...metadata(true), hasAudio: false })).toBe(false);
        expect(inferVideoHasAudio({ ...metadata(true), hasAudio: true, workflowKind: "reference_video", assetTags: ["导演台白膜"] })).toBe(false);
        expect(inferVideoHasAudio(undefined)).toBeUndefined();
    });

    test("generation defaults canonicalize boolean JSON before persisting a result", () => {
        for (const value of [true, false]) {
            const explicit = JSON.parse(JSON.stringify({ videoGenerateAudio: value }));
            const defaults = resolveModelGenerationDefaults(defaultConfig, "seedance-2.0", "video", explicit);
            expect(defaults.videoGenerateAudio).toBe(String(value));
            expect(inferVideoHasAudio(mediaResultMetadata("generated", { generateAudio: defaults.videoGenerateAudio }))).toBe(value);
        }
    });

    test("preferredMediaGeneratorMetadata carries remembered image and video parameters to newly created nodes", () => {
        const previous = useCreationPreferencesStore.getState().preferences;
        try {
            useCreationPreferencesStore.setState({
                preferences: {
                    image: { ratio: "16:9", quality: "2k", count: "2" },
                    video: { ratio: "9:16", seconds: "10", videoQuality: "1080p", generateAudio: "false" },
                },
            });
            const config = normalizeConfigSnapshot({
                config: {
                    ...defaultConfig,
                    channels: [{
                        id: "beeftv",
                        name: "BeefTV",
                        baseUrl: "https://api.beeftv.ai/v1",
                        apiKey: "sk-test",
                        apiFormat: "openai",
                        pinned: true,
                        models: ["gpt-image-1", "seedance-2.0"],
                    }],
                },
            }).config;
            const imageMeta = preferredMediaGeneratorMetadata(config, "image");
            expect(imageMeta.nodeRole).toBe("generator");
            expect(imageMeta.size).toBe("16:9");
            expect(imageMeta.count).toBe(2);

            const videoMeta = preferredMediaGeneratorMetadata(config, "video");
            expect(videoMeta.nodeRole).toBe("generator");
            expect(videoMeta.size).toBe("9:16");
            expect(videoMeta.seconds).toBe("10");
            expect(videoMeta.generateAudio).toBe("false");
        } finally {
            useCreationPreferencesStore.setState({ preferences: previous });
        }
    });

    test("global videoDefaultAudio forces audio on/off across new nodes, model switches, and unconfigured nodes while per-node setting wins", () => {
        const previousCreation = useCreationPreferencesStore.getState().preferences;
        const previousWorkspace = useWorkspaceSettingsStore.getState().preferences;
        try {
            useCreationPreferencesStore.setState({ preferences: {} });
            const wanCapability = defaultModelCapabilityConfig("dashscope-wan-video");
            wanCapability.video!.generateAudio = { supported: true, default: false };
            const silentCapability = defaultModelCapabilityConfig("kling-video");
            silentCapability.video!.generateAudio = { supported: false, default: false };
            const seedanceCapability = defaultModelCapabilityConfig("volcengine-ark-seedance");
            seedanceCapability.video!.generateAudio = { supported: true, default: true };

            const config = normalizeConfigSnapshot({
                config: {
                    ...defaultConfig,
                    videoModel: "custom::wan-video",
                    channels: [{
                        id: "custom",
                        name: "Custom",
                        baseUrl: "https://example.test/v1",
                        apiKey: "fixture",
                        apiFormat: "openai",
                        models: ["wan-video", "seedance-2.0", "kling-silent"],
                        modelProfiles: [
                            { model: "wan-video", capability: "video", protocol: "dashscope-wan-video", capabilityConfig: wanCapability },
                            { model: "seedance-2.0", capability: "video", protocol: "volcengine-ark-seedance", capabilityConfig: seedanceCapability },
                            { model: "kling-silent", capability: "video", protocol: "kling-video", capabilityConfig: silentCapability },
                        ],
                    }],
                },
            }).config;

            // Global "on" overrides Wan's model default (false) across all 3 paths.
            useWorkspaceSettingsStore.setState({
                preferences: { ...previousWorkspace, videoDefaultAudio: "on" },
            });
            expect(preferredMediaGeneratorMetadata(config, "video").generateAudio).toBe("true");
            expect(videoModelSelectionPatch(config, "custom::wan-video").generateAudio).toBe("true");
            const unconfiguredWan: CanvasNodeData = {
                id: "v-1",
                type: CanvasNodeType.Video,
                title: "video",
                position: { x: 0, y: 0 },
                width: 320,
                height: 180,
                metadata: { model: "custom::wan-video" },
            };
            expect(buildGenerationConfig(config, unconfiguredWan, "video").videoGenerateAudio).toBe("true");

            // Explicit per-node "false" always overrides global "on".
            const mutedWan: CanvasNodeData = { ...unconfiguredWan, metadata: { model: "custom::wan-video", generateAudio: "false" } };
            expect(buildGenerationConfig(config, mutedWan, "video").videoGenerateAudio).toBe("false");

            // Models that do not support generateAudio do not receive generateAudio metadata.
            expect(preferredMediaGeneratorMetadata(config, "video", { model: "custom::kling-silent" }).generateAudio).toBeUndefined();

            // Global "off" overrides Seedance's default (true), while explicit per-node "true" wins.
            useWorkspaceSettingsStore.setState({
                preferences: { ...previousWorkspace, videoDefaultAudio: "off" },
            });
            expect(videoModelSelectionPatch(config, "custom::seedance-2.0").generateAudio).toBe("false");
            const unconfiguredSeedance: CanvasNodeData = { ...unconfiguredWan, metadata: { model: "custom::seedance-2.0" } };
            expect(buildGenerationConfig(config, unconfiguredSeedance, "video").videoGenerateAudio).toBe("false");
            const loudSeedance: CanvasNodeData = { ...unconfiguredWan, metadata: { model: "custom::seedance-2.0", generateAudio: "true" } };
            expect(buildGenerationConfig(config, loudSeedance, "video").videoGenerateAudio).toBe("true");
        } finally {
            useCreationPreferencesStore.setState({ preferences: previousCreation });
            useWorkspaceSettingsStore.setState({ preferences: previousWorkspace });
        }
    });

    test("rememberVideoAudioPreference saves immediately on toggle and carries across sibling models in same display group", () => {
        const previousCreation = useCreationPreferencesStore.getState().preferences;
        const previousWorkspace = useWorkspaceSettingsStore.getState().preferences;
        try {
            useCreationPreferencesStore.setState({ preferences: {} });
            useWorkspaceSettingsStore.setState({
                preferences: { ...previousWorkspace, videoDefaultAudio: "model" },
            });
            const cap = defaultModelCapabilityConfig("volcengine-ark-seedance");
            cap.video!.generateAudio = { supported: true, default: false };
            const config = normalizeConfigSnapshot({
                config: {
                    ...defaultConfig,
                    videoModel: "ch1::seedance-pro",
                    channels: [
                        {
                            id: "ch1",
                            name: "Ch1",
                            baseUrl: "https://example.test/v1",
                            apiKey: "fixture",
                            apiFormat: "openai",
                            models: ["seedance-pro"],
                            modelProfiles: [{ model: "seedance-pro", displayName: "Seedance Pro", capability: "video", protocol: "volcengine-ark-seedance", capabilityConfig: cap }],
                        },
                        {
                            id: "ch2",
                            name: "Ch2",
                            baseUrl: "https://example2.test/v1",
                            apiKey: "fixture",
                            apiFormat: "openai",
                            models: ["seedance-pro-alt"],
                            modelProfiles: [{ model: "seedance-pro-alt", displayName: "Seedance Pro", capability: "video", protocol: "volcengine-ark-seedance", capabilityConfig: cap }],
                        },
                    ],
                },
            }).config;

            useCreationPreferencesStore.getState().rememberVideoAudioPreference("ch1::seedance-pro", "true");
            expect(preferredMediaGeneratorMetadata(config, "video", { model: "ch1::seedance-pro" }).generateAudio).toBe("true");
            // Switching to sibling model in the same display group inherits remembered audio.
            expect(videoModelSelectionPatch(config, "ch2::seedance-pro-alt").generateAudio).toBe("true");
        } finally {
            useCreationPreferencesStore.setState({ preferences: previousCreation });
            useWorkspaceSettingsStore.setState({ preferences: previousWorkspace });
        }
    });
});
