import { expect, test } from "bun:test";
import { applyVerifiedDefaultModel, describeConnectionTest, buildVerifiedModelProfilePatch, defaultConfigModelKeyForCapability, testChannelModelConnection } from "@/lib/model-connection-test";
import { createModelChannel, defaultConfig, encodeChannelModel, resolveModelRequestConfig } from "@/stores/use-config-store";
import { useModelConnectionTests } from "@/stores/use-model-connection-tests";
import { defaultModelCapabilityConfig } from "@/lib/model-capabilities";

const channel = createModelChannel({ id: "test", apiKey: "fake", baseUrl: "https://example.invalid", models: ["test-model"] });

test("text requires final nonempty content", async () => {
    expect(await testChannelModelConnection(channel, "test-model", "text", "chat-completion", async () => ({ text: "OK" }))).toContain("文本响应");
    await expect(testChannelModelConnection(channel, "test-model", "text", "chat-completion", async () => ({ text: " " }))).rejects.toThrow("没有返回可用结果");
});
test("media requires a final result, not only a submitted task", async () => {
    expect(await testChannelModelConnection(channel, "test-model", "image", "openai-image", async () => ({ images: [{ dataUrl: "https://example.invalid/image.png" }] }))).toContain("已完成图片生成");
    await expect(testChannelModelConnection(channel, "test-model", "audio", "openai-audio", async () => ({}))).rejects.toThrow("没有返回可用结果");
    await expect(testChannelModelConnection(channel, "test-model", "video", "openai-videos", async () => ({}))).rejects.toThrow("没有返回可用结果");
});
test("video waits for completion with the lowest supported test specification", async () => {
    const capabilityConfig = defaultModelCapabilityConfig("openai-videos", "test-model");
    capabilityConfig.video!.duration = { selection: "enum", values: [8, 4, 12], default: 8 };
    capabilityConfig.video!.defaultRatio = "9:16";
    capabilityConfig.video!.resolutions = ["1080", "720"];
    const configured = { ...channel, modelProfiles: [{ model: "test-model", capability: "video" as const, protocol: "openai-videos", capabilityConfig }] };
    expect(describeConnectionTest(configured, "test-model", "video", "openai-videos").detail).toContain("1 条视频，4 秒，720p，9:16");
    const result = await testChannelModelConnection(configured, "test-model", "video", "openai-videos", async ({ config }) => {
        expect(config).toMatchObject({ videoSeconds: "4", size: "9:16", vquality: "720" });
        return { video: { storageKey: "test-video", dataUrl: "" } };
    });
    expect(result).toContain("已完成视频生成");
    expect(result).not.toContain("画布");
});

test("reference_to_video-only video models attach a reference test video automatically", async () => {
    const capabilityConfig = defaultModelCapabilityConfig("ll2-auto-hd-video", "auto-hd");
    capabilityConfig.video!.operations = ["reference_to_video"];
    capabilityConfig.video!.defaultOperation = "reference_to_video";
    capabilityConfig.video!.references.maxVideos = 1;
    capabilityConfig.video!.references.maxImages = 0;
    const configured = {
        ...channel,
        models: ["auto-hd"],
        modelProfiles: [
            {
                model: "auto-hd",
                capability: "video" as const,
                protocol: "ll2-auto-hd-video",
                defaultOptions: { testVideoUrl: "https://example.invalid/sample.mp4" },
                capabilityConfig,
            },
        ],
    };
    const result = await testChannelModelConnection(configured, "auto-hd", "video", "ll2-auto-hd-video", async ({ referenceVideos }) => {
        expect(referenceVideos).toHaveLength(1);
        expect(referenceVideos?.[0]?.url).toBe("https://example.invalid/sample.mp4");
        return { video: { storageKey: "test-video", dataUrl: "" } };
    });
    expect(result).toContain("已完成视频生成");

    const missingVideoUrl = {
        ...configured,
        models: ["custom-ref-video"],
        modelProfiles: [{ ...configured.modelProfiles[0], model: "custom-ref-video", protocol: "openai-videos" as const, defaultOptions: undefined }],
    };
    expect(describeConnectionTest(missingVideoUrl, "custom-ref-video", "video", "openai-videos").disabled).toContain("参考视频");
    expect(describeConnectionTest(configured, "auto-hd", "video", "ll2-auto-hd-video").detail).toContain("测试视频链接");
    await expect(testChannelModelConnection(missingVideoUrl, "custom-ref-video", "video", "openai-videos", async () => ({}))).rejects.toThrow("暂不支持在此直接测试");
});

test("buildVerifiedModelProfilePatch persists missing protocol so canvas requests resolve third-party channels", () => {
    const patch = buildVerifiedModelProfilePatch(
        createModelChannel({
            id: "toapis",
            name: "toapis",
            apiFormat: "openai",
            baseUrl: "https://toapis.cn",
            apiKey: "sk-test",
            models: ["sora-2-pro"],
        }),
        "sora-2-pro",
        "video",
        "openai-videos",
    );
    expect(patch).not.toBeNull();
    expect(patch?.protocol).toBe("openai-videos");
    expect(patch?.capability).toBe("video");

    const updatedChannel = createModelChannel({
        id: "toapis",
        name: "toapis",
        apiFormat: "openai",
        baseUrl: "https://toapis.cn",
        apiKey: "sk-test",
        models: ["sora-2-pro"],
        modelProfiles: [{ model: "sora-2-pro", ...patch! }],
    });
    const resolved = resolveModelRequestConfig(
        {
            channelMode: "remote",
            baseUrl: "https://beeftv.cn",
            apiKey: "",
            apiFormat: "openai",
            model: "toapis::sora-2-pro",
            textModel: "",
            imageModel: "",
            videoModel: "toapis::sora-2-pro",
            audioModel: "",
            models: ["toapis::sora-2-pro"],
            channels: [updatedChannel],
        },
        "toapis::sora-2-pro",
    );
    expect(resolved.interfaceType).toBe("openai-videos");
    expect(resolved.baseUrl).toBe("https://toapis.cn");
});

test("buildVerifiedModelProfilePatch preserves existing user capabilityConfig when only protocol is missing", () => {
    const customCapability = { version: 2 as const, video: { ratios: ["9:16"], defaultRatio: "9:16", resolutions: ["720p"], defaultResolution: "720p", duration: { selection: "enum" as const, values: [8], default: 8 }, operations: ["text2video" as const] } };
    const patch = buildVerifiedModelProfilePatch(
        createModelChannel({
            id: "relay",
            name: "relay",
            apiFormat: "openai",
            baseUrl: "https://relay.example.com",
            apiKey: "sk-test",
            models: ["sora-2-pro"],
            modelProfiles: [{ model: "sora-2-pro", capability: "video", capabilitySource: "user", capabilityConfig: customCapability }],
        }),
        "sora-2-pro",
        "video",
        "openai-videos",
    );
    expect(patch).toEqual({
        protocol: "openai-videos",
        capability: "video",
    });
});

test("defaultConfigModelKeyForCapability maps primary media capabilities cleanly", () => {
    expect(defaultConfigModelKeyForCapability("image")).toBe("imageModel");
    expect(defaultConfigModelKeyForCapability("video")).toBe("videoModel");
    expect(defaultConfigModelKeyForCapability("text")).toBe("textModel");
    expect(defaultConfigModelKeyForCapability("audio")).toBe("audioModel");
    expect(defaultConfigModelKeyForCapability("")).toBeNull();
});

test("只有当前连接的成功测试能更改指定默认模型，其他偏好不变", () => {
    const current = { ...channel, modelProfiles: [{ model: "test-model", capability: "image" as const, protocol: "openai-image" }] };
    const key = encodeChannelModel(current.id, "test-model");
    const config = { ...defaultConfig, channels: [current], videoModel: "keep-video", userModelPreferences: { hiddenModels: [key, "other"], pinnedModels: ["pinned"] } };
    const apply = (live = current) => applyVerifiedDefaultModel(
        { ...config, channels: [live] }, useModelConnectionTests.getState().receipts, current.id, "test-model", "image",
    );
    useModelConnectionTests.getState().record(current, "test-model", { detail: "failed", success: false });
    expect(apply()).toBeNull();
    useModelConnectionTests.getState().record(current, "test-model", { detail: "ok", success: true });
    expect(apply({ ...current, apiKey: "different" })).toBeNull();
    expect(apply({ ...current, enabled: false })).toBeNull();
    expect(apply({ ...current, scope: "system" })).toBeNull();
    expect(apply({ ...current, models: [] })).toBeNull();
    expect(apply({ ...current, modelProfiles: [] })).toBeNull();
    expect(applyVerifiedDefaultModel(config, useModelConnectionTests.getState().receipts, current.id, "test-model", "video")).toBeNull();
    const next = apply();
    expect(next?.imageModel).toBe(key);
    expect(next?.videoModel).toBe("keep-video");
    expect(next?.userModelPreferences?.hiddenModels).toEqual(["other"]);
    expect(next?.userModelPreferences?.pinnedModels).toEqual(["pinned"]);
    expect(config.userModelPreferences.hiddenModels).toContain(key);
});
