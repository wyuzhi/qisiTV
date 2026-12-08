import { expect, test } from "bun:test";
import { buildCanvasGenerationRequirements, buildGenerationConfig, imageModelSelectionPatch, newCanvasMediaGeneratorMetadata, preferredMediaGeneratorMetadata, resolvedCanvasGenerationRequirements } from "@/lib/canvas/canvas-generation-config";
import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";
import { mergedImageCapabilityConfig, modelCompatibilityError } from "@/lib/model-selection";
import { defaultConfig, normalizeConfigSnapshot, type AiConfig } from "@/stores/use-config-store";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const input = { textCount: 1, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 };
const node: CanvasNodeData = { id: "target", type: CanvasNodeType.Video, title: "target", position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { model: "channel::cinema-text", seconds: "5", size: "16:9", generateAudio: "false", watermark: "false" } };

function config(): AiConfig {
    const profiles = [
        { model: "cinema-text", displayName: "Cinema", operation: "text_to_video", images: 0 },
        { model: "cinema-image", displayName: "Cinema", operation: "image_to_video", images: 1 },
        { model: "other-image", displayName: "Other product", operation: "image_to_video", images: 9 },
    ].map(({ operation, images, ...model }) => {
        const capabilityConfig = defaultModelCapabilityConfig();
        capabilityConfig.video!.operations = [operation];
        capabilityConfig.video!.references.maxImages = images;
        return { ...model, capability: "video" as const, capabilityConfig, capabilitySource: "user" as const };
    });
    return { ...defaultConfig, channels: [{ id: "channel", name: "Test", baseUrl: "https://example.test", apiKey: "fixture", apiFormat: "openai", models: profiles.map(profile => profile.model), modelProfiles: profiles }], videoModel: "channel::cinema-text", videoSeconds: "10", videoGenerateAudio: "true", videoWatermark: "true" };
}

test("preview and resolved selection use node duration and the same display-model group", () => {
    const global = config();
    const preview = buildCanvasGenerationRequirements(global, node, "video", input);
    expect(preview.videoSeconds).toBe("5");
    expect(preview.options).toMatchObject({ videoSeconds: 5, videoGenerateAudio: false, videoWatermark: false });
    const resolved = buildGenerationConfig(global, node, "video", preview);
    expect(resolved.model).toBe("channel::cinema-image");
    expect(modelCompatibilityError(resolved, resolved.model, buildCanvasGenerationRequirements(resolved, node, "video", input))).toBe("");
    expect(global.videoModel).toBe("channel::cinema-text");
    expect(node.metadata?.model).toBe("channel::cinema-text");
});

test("incompatible references never select a different display-model product", () => {
    const global = config();
    const twoImages = { ...input, imageCount: 2 };
    const requirements = buildCanvasGenerationRequirements(global, node, "video", twoImages);
    const resolved = buildGenerationConfig(global, node, "video", requirements);
    expect(resolved.model).toBe("channel::cinema-text");
    expect(modelCompatibilityError(resolved, resolved.model, requirements)).not.toBe("");
});

test("character preview reserves minimum capacity while resolved input uses actual images", () => {
    const global = config();
    const preview = buildCanvasGenerationRequirements(global, node, "video", { ...input, imageCount: 0, characterCount: 1 });
    const resolved = buildCanvasGenerationRequirements(global, node, "video", { ...input, imageCount: 2, characterCount: 0 });
    expect(preview.input).toMatchObject({ imageCount: 0, characterCount: 1 });
    expect(resolved.input).toMatchObject({ imageCount: 2, characterCount: 0 });
});

test("image preview uses canvas count and transparent background instead of unrelated global count", () => {
    const global = { ...defaultConfig, count: "1", canvasImageCount: "4", transparentBackground: "true" };
    const imageNode = { ...node, type: CanvasNodeType.Image, metadata: { transparentBackground: "false" } };
    expect(buildCanvasGenerationRequirements(global, imageNode, "image", input).options).toMatchObject({ count: 4, transparentBackground: false });
});

test("resolved requirements retain admitted defaults rather than restoring raw node or canvas values", () => {
    const resolved = { ...defaultConfig, count: "2", canvasImageCount: "4", size: "3:2" };
    const imageNode = { ...node, type: CanvasNodeType.Image, metadata: { count: 9, size: "1:1" } };
    expect(resolvedCanvasGenerationRequirements(resolved, imageNode, "image", input).options).toMatchObject({ count: 2, size: "3:2" });
});

test("new image nodes change a remembered square to 16:9 at the same pixel tier", () => {
    const previous = useCreationPreferencesStore.getState().preferences;
    const imageModel = "image-wide";
    const capabilityConfig = defaultModelCapabilityConfig("openai-image", imageModel);
    capabilityConfig.image!.size = {
        parameter: "size", allowCustom: false, default: "1024x1024",
        values: ["1024x1024", "1824x1024", "2048x2048", "2560x1440"],
    };
    const global = normalizeConfigSnapshot({ config: {
        ...defaultConfig, imageModel: `channel::${imageModel}`,
        channels: [{
            id: "channel", name: "Fixture", baseUrl: "https://example.test", apiKey: "fixture",
            models: [imageModel], modelProfiles: [{ model: imageModel, protocol: "openai-image", capability: "image", capabilityConfig }],
        }],
    } }).config;
    try {
        useCreationPreferencesStore.setState({ preferences: { image: { ratio: "2048x2048", count: "2" } } });
        expect(newCanvasMediaGeneratorMetadata(global, "image")).toMatchObject({ size: "2560x1440", count: 2 });
        expect(newCanvasMediaGeneratorMetadata(global, "image", { size: "2048x2048" }).size).toBe("2048x2048");
    } finally {
        useCreationPreferencesStore.setState({ preferences: previous });
    }
});

test("new image nodes and model switching use the same managed ratio presets as the settings panel", () => {
    const model = "beeftv::custom-pixels";
    const capabilityConfig = defaultModelCapabilityConfig("openai-image", "custom-pixels");
    capabilityConfig.image!.size = {
        parameter: "size", allowCustom: true, default: "2048x2048", values: ["2048x2048"],
        presets: [{ tier: "2k", ratio: "1:1", width: 2048, height: 2048, size: "2048x2048" }],
    };
    const config = { ...defaultConfig, model, imageModel: model, size: "2048x2048", channels: [{
        id: "beeftv", name: "BeefTV", baseUrl: "", apiKey: "", credentialRef: "managed-fixture",
        models: ["custom-pixels"], modelProfiles: [{
            model: "custom-pixels", capability: "image" as const, protocol: "openai-image" as const,
            capabilityConfig, imageCapabilitiesVersion: "1",
        }],
    }] };
    const presets = mergedImageCapabilityConfig(config, model).size.presets;
    expect(presets?.find(({ ratio }) => ratio === "16:9")?.size).toBe("2048x1152");
    expect(newCanvasMediaGeneratorMetadata(config, "image").size).toBe("2048x1152");
    expect(imageModelSelectionPatch({ ...config, size: "1152x2048" }, model).size).toBe("1152x2048");
});

test("switching image models preserves the ratio using the new model's supported pixels", () => {
    const profiles = Object.entries({
        before: ["2560x1440", "1440x2560"],
        after: ["1024x1024", "1824x1024", "1024x1824"],
        landscape: ["1024x1024", "1824x1024"],
        square: ["1024x1024"],
    }).map(([model, values]) => {
        const capabilityConfig = defaultModelCapabilityConfig("openai-image", model);
        capabilityConfig.image!.size = { parameter: "size", values, default: values[0], allowCustom: false };
        return { model, capability: "image" as const, protocol: "openai-image" as const, capabilityConfig };
    });
    const global = normalizeConfigSnapshot({ config: {
        ...defaultConfig, model: "channel::before", imageModel: "channel::before",
        channels: [{
            id: "channel", name: "Fixture", baseUrl: "https://example.test", apiKey: "fixture",
            models: profiles.map(({ model }) => model), modelProfiles: profiles,
        }],
    } }).config;
    expect(imageModelSelectionPatch({ ...global, size: "2560x1440" }, "channel::after").size).toBe("1824x1024");
    expect(imageModelSelectionPatch({ ...global, size: "1440x2560" }, "channel::after").size).toBe("1024x1824");
    expect(imageModelSelectionPatch({ ...global, size: "1440x2560" }, "channel::landscape").size).toBe("1824x1024");
    expect(imageModelSelectionPatch({ ...global, size: "1440x2560" }, "channel::square").size).toBe("1024x1024");
});

for (const savedModel of [false, true]) {
    for (const mode of ["image", "video"] as const) {
        test(`new ${mode} nodes preserve parameters supported by another same-name model, saved model: ${savedModel}`, () => {
            const previous = useCreationPreferencesStore.getState().preferences;
            try {
                const profiles = ["low", "high"].map((tier) => {
                    const capabilityConfig = defaultModelCapabilityConfig(mode === "image" ? "openai-image" : "openai-videos");
                    const size = tier === "low" ? "1024x1024" : "4096x4096";
                    capabilityConfig.image!.size = { parameter: "size", values: [size], default: size, allowCustom: false };
                    capabilityConfig.video!.duration = { selection: "enum", values: [tier === "low" ? 5 : 10], default: tier === "low" ? 5 : 10 };
                    return { model: `${mode}-${tier}`, displayName: "Same product", capability: mode, protocol: mode === "image" ? "openai-image" as const : "openai-videos" as const, capabilityConfig, capabilitySource: "user" as const };
                });
                const global = normalizeConfigSnapshot({ config: {
                    ...defaultConfig,
                    imageModel: "channel::image-low",
                    videoModel: "channel::video-low",
                    channels: [{ id: "channel", name: "Fixture", baseUrl: "https://example.test", apiKey: "fixture", apiFormat: "openai", models: profiles.map(profile => profile.model), modelProfiles: profiles }],
                } }).config;
                useCreationPreferencesStore.setState({ preferences: {
                    [mode]: { ...(savedModel ? { model: `channel::${mode}-low` } : {}), ...(mode === "image" ? { ratio: "4096x4096" } : { seconds: "10" }) },
                } });
                const restored = preferredMediaGeneratorMetadata(global, mode);
                expect(restored.model).toBe(`channel::${mode}-high`);
                expect(mode === "image" ? restored.size : restored.seconds).toBe(mode === "image" ? "4096x4096" : "10");
                const generated = buildGenerationConfig(global, { ...node, type: mode === "image" ? CanvasNodeType.Image : CanvasNodeType.Video, metadata: restored }, mode);
                expect(generated.model).toBe(`channel::${mode}-high`);
                expect(mode === "image" ? generated.size : generated.videoSeconds).toBe(mode === "image" ? "4096x4096" : "10");

                useCreationPreferencesStore.setState({ preferences: { [mode]: { ...(savedModel ? { model: `channel::${mode}-low` } : {}), ...(mode === "image" ? { ratio: "8192x8192" } : { seconds: "20" }) } } });
                const unsupported = preferredMediaGeneratorMetadata(global, mode);
                expect(mode === "image" ? unsupported.size : unsupported.seconds).toBe(mode === "image" ? "1024x1024" : "5");
            } finally {
                useCreationPreferencesStore.setState({ preferences: previous });
            }
        });
    }
}
