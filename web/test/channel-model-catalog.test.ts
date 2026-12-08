import { afterEach, describe, expect, test } from "bun:test";
import { App } from "antd";
import axios from "axios";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasVideoSettingsPopover } from "../src/components/canvas/canvas-video-settings-popover";
import { VideoSettingsPanel } from "../src/components/video-settings-panel";
import { canvasThemes } from "../src/lib/canvas-theme";
import { applyFetchedChannelModelCatalog, mergeFetchedChannelModelProfiles, type ChannelModelCatalogItem } from "../src/lib/channel-model-catalog";
import { defaultModelCapabilityConfig, modelCapabilityConfigFor, videoDurationOptions } from "../src/lib/model-capabilities";
import { runtimeProtocolDefinitions, setRuntimeProtocolDefinitions } from "../src/lib/model-protocols";
import { hasDeclaredModelCapability } from "../src/lib/model-selection";
import { ChannelModelSettings } from "../src/pages/settings/channel-model-settings";
import { fetchChannelModels } from "../src/services/api/image";
import { fetchPluginProviderCatalog } from "../src/services/api/plugin-catalog";
import { disconnectBeefTVConnection } from "../src/services/api/beeftv-connection";
import { apiClient } from "../src/services/api/request";
import { createModelChannel, defaultConfig, modelDisplayName, normalizeConfigSnapshot, resolveModelRequestConfig, selectableModelsByCapability, type AiConfig } from "../src/stores/use-config-store";

const originalAxiosRequest = axios.request;
const originalApiRequest = apiClient.request;

test("陌生图片ID刷新服务端能力后可选，保留零文件上限和新增质量", () => {
    const model = "opaque-future-2030";
    const channel = createModelChannel({ id: "beeftv", baseUrl: "https://beeftv.app", credentialRef: "beeftv", models: [model] });
    const image = defaultModelCapabilityConfig("openai-image", model).image!;
    image.references.maxImageBytes = 0;
    image.quality = { supported: true, values: ["ultra"], default: "ultra" };
    image.maxOutputs = 4;
    image.fixedOutputs = 4;
    channel.modelProfiles = mergeFetchedChannelModelProfiles(channel, [{ id: model, supportedEndpointTypes: ["image-generation"], imageCapabilities: image, imageCapabilitiesVersion: "v1" }]);
    const config = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel] } }).config;
    expect(selectableModelsByCapability(config, "image")).toContain(`beeftv::${model}`);
    expect(resolveModelRequestConfig(config, `beeftv::${model}`).model).toBe(model);
    expect(modelCapabilityConfigFor(config, `beeftv::${model}`).image).toEqual(image);
    const changed = structuredClone(image);
    changed.references.maxImages = 7;
    channel.modelProfiles = mergeFetchedChannelModelProfiles(channel, [{ id: model, supportedEndpointTypes: ["image-generation"], imageCapabilities: changed, imageCapabilitiesVersion: "v2" }]);
    expect(modelCapabilityConfigFor({ channels: [channel] }, model).image!.references.maxImages).toBe(7);
    expect(channel.modelProfiles[0]!.imageCapabilitiesVersion).toBe("v2");
    channel.modelProfiles = mergeFetchedChannelModelProfiles(channel, [{ id: model, supportedEndpointTypes: ["image-generation"] }]);
    expect(channel.modelProfiles[0]!.imageCapabilitiesVersion).toBe("v2");
    expect(channel.modelProfiles[0]!.capabilityConfig!.image).toEqual(changed);
});

test("官方GPT图片旧默认配置升级质量和21:9尺寸，保留显式限制与第三方配置", () => {
    const model = "gpt-image-2.5-flare";
    const legacy = defaultModelCapabilityConfig("openai-image", "gpt-image-2");
    legacy.image!.quality = { supported: true, values: ["auto", "low", "medium", "high"], default: "auto" };
    legacy.image!.size.values = ["2048x878"];
    legacy.image!.size.default = "2048x878";
    legacy.image!.size.presets = [{ tier: "1k", ratio: "21:9", size: "2048x878", width: 2048, height: 878 }];
    const configFor = (baseUrl: string, capabilityConfig = legacy) => normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [createModelChannel({ id: "beeftv", baseUrl, models: [model], modelProfiles: [{ model, capability: "image", protocol: "openai-image", capabilityConfig }] })] } }).config;
    const upgraded = configFor("https://beeftv.app/v1").channels[0]!.modelProfiles![0]!.capabilityConfig!.image!;
    expect(upgraded.quality.values).toEqual(["auto", "low", "medium", "high", "xhigh", "max"]);
    expect(upgraded.size.default).toBe("2048x880");
    expect(upgraded.size.presets![0]!.height).toBe(880);
    expect(legacy.image!.size.values).toEqual(["2048x878"]);
    const restricted = structuredClone(legacy);
    restricted.image!.quality = { supported: true, values: ["low"], default: "low" };
    expect(configFor("https://beeftv.app/v1", restricted).channels[0]!.modelProfiles![0]!.capabilityConfig!.image!.quality.values).toEqual(["low"]);
    expect(configFor("https://custom.example.com/v1").channels[0]!.modelProfiles![0]!.capabilityConfig!.image!.quality.values).toEqual(["auto", "low", "medium", "high"]);
});

afterEach(() => {
    axios.request = originalAxiosRequest;
    apiClient.request = originalApiRequest;
    setRuntimeProtocolDefinitions([]);
});

test("backend discovery forwards cancellation and preserves AbortError", async () => {
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    apiClient.request = (async (config: { signal?: AbortSignal }) => {
        received = config.signal;
        throw new DOMException("cancelled", "AbortError");
    }) as typeof apiClient.request;
    await expect(fetchChannelModels(createModelChannel({ id: "custom", baseUrl: "https://example.test/v1", apiKey: "dummy" }), true, controller.signal)).rejects.toBeInstanceOf(DOMException);
    expect(received).toBe(controller.signal);
});

const omniCatalog: ChannelModelCatalogItem = {
    id: "omni",
    displayName: "Omni Flash",
    modelType: "video",
    supportsImages: false,
    minImages: 0,
    maxImages: 0,
    defaultParameters: { aspectRatio: "16:9", durationSeconds: "10" },
    options: {
        aspectRatio: [{ value: "16:9" }, { value: "9:16" }],
        durationSeconds: [{ value: "8" }, { value: "10" }],
    },
};

function configForCatalog(catalog: ChannelModelCatalogItem[], input: Partial<AiConfig> = {}) {
    const channel = createModelChannel({
        id: "flow",
        name: "Flow2API",
        baseUrl: "https://flow.example",
        apiKey: "synthetic-test-key",
        apiFormat: "openai",
        models: catalog.map((item) => item.id),
    });
    const configured = { ...channel, modelProfiles: mergeFetchedChannelModelProfiles(channel, catalog) };
    const normalized = normalizeConfigSnapshot({
        config: {
            ...defaultConfig,
            ...input,
            channels: [configured],
            model: `flow::${catalog[0]!.id}`,
            videoModel: `flow::${catalog[0]!.id}`,
        },
    }).config;
    return input.vquality ? { ...normalized, vquality: input.vquality } : normalized;
}

function formEntries(body: unknown) {
    expect(body).toBeInstanceOf(FormData);
    return Object.fromEntries(Array.from((body as FormData).entries()).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

describe("public channel model catalog", () => {
    test("managed catalog drops delayed results after the enterprise connection changes", async () => {
        let release!: () => void;
        apiClient.request = (async (request) => {
            if (request.url === "/beeftv/connection/models") await new Promise<void>((resolve) => { release = resolve; });
            return { status: 200, data: { code: 0, data: { models: [{ id: "seedance-2.0-portrait" }] }, msg: "" } };
        }) as typeof apiClient.request;
        const pending = fetchChannelModels(createModelChannel({ id: "beeftv", credentialRef: "beeftv" }), true);
        const outcome = pending.catch((error) => error);
        await disconnectBeefTVConnection();
        release();
        expect(await outcome).toMatchObject({ name: "BeefTVConnectionChangedError" });
    });
    test("managed catalog refresh preserves server-delivered model order", async () => {
        const serverOrder = ["seedance-2.0-fast", "seedance-2.0-mini", "seedance-2.0", "wan3.0-video", "minimax-h3", "kling-video-v3"];
        apiClient.request = (async () => ({
            status: 200,
            data: { code: 0, data: { models: serverOrder.map((id) => ({ id, modelType: "video" })) }, msg: "" },
        })) as typeof apiClient.request;
        const result = await fetchChannelModels(createModelChannel({ id: "beeftv", credentialRef: "beeftv" }), true);
        expect(result.models).toEqual(serverOrder);
        expect(result.catalog.map((item) => item.id)).toEqual(serverOrder);
    });
    test("managed catalog refresh persists through the trusted endpoint without accepting client credentials or prices", async () => {
        const requests: Array<{ url?: string; data?: unknown }> = [];
        apiClient.request = (async (request) => {
            requests.push(request);
            return { status: 200, data: { code: 0, data: { models: [{ id: "seedance-2.0-portrait" }] }, msg: "" } };
        }) as typeof apiClient.request;
        await fetchChannelModels(createModelChannel({ id: "beeftv", credentialRef: "beeftv", apiKey: "synthetic-ignored", baseUrl: "https://ignored.example" }), true);
        expect(requests[0]?.url).toBe("/beeftv/connection/models");
        expect(requests[0]?.data).toEqual({});
        await fetchChannelModels(createModelChannel({ id: "manual", apiKey: "synthetic-local", baseUrl: "https://manual.example" }), true);
        expect(requests[1]?.url).toBe("/ai/models");
        expect(requests[1]?.data).toMatchObject({ baseUrl: "https://manual.example", apiKey: "synthetic-local" });
    });
    test("backend catalogue authentication failure keeps its actionable message", async () => {
        apiClient.request = (async () => ({ status: 502, data: { code: 502, data: null, msg: "模型服务鉴权失败，请检查 API Key", reason: "bad_gateway" } })) as typeof apiClient.request;
        await expect(fetchChannelModels(createModelChannel({ apiKey: "synthetic-invalid" }), true)).rejects.toThrow("模型服务鉴权失败，请检查 API Key");
    });
    test("direct discovery forwards custom headers for OpenAI and Gemini", async () => {
        const requests: Array<Record<string, unknown>> = [];
        axios.request = (async (request: Record<string, unknown>) => {
            requests.push(request);
            return { status: 200, data: { data: [{ id: "custom-model" }], models: [{ name: "models/gemini-pro" }] } };
        }) as typeof axios.request;
        for (const apiFormat of ["openai", "gemini"] as const) {
            await fetchChannelModels(createModelChannel({ baseUrl: "https://provider.example", apiFormat, apiKey: "synthetic-key", headers: [{ name: "X-Project-Key", value: "synthetic-header" }] }));
        }
        expect(requests).toHaveLength(2);
        for (const request of requests) {
            const headers = request.headers as Record<string, string>;
            expect(JSON.parse(atob(headers["x-canvas-upstream-headers"]))).toEqual([{ name: "X-Project-Key", value: "synthetic-header" }]);
        }
    });
    test("keeps the fetched BeefTV catalog dynamic while normalizing discovered image profiles", () => {
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.app",
            apiKey: "synthetic-test-key",
            models: ["gpt-5.6-sol", "gpt-image-2", "hy-image-v3", "brand-new-upstream-model"],
        });
        const normalized = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], imageModel: "beeftv::gpt-image-2" } }).config;
        const beef = normalized.channels[0]!;

        expect(beef.models).toEqual(["gpt-5.6-sol", "gpt-image-2", "hy-image-v3", "brand-new-upstream-model"]);
        expect(beef.modelProfiles?.filter((item) => item.capability === "video")).toEqual([]);
        expect(beef.modelProfiles).toEqual(expect.arrayContaining([
            expect.objectContaining({ model: "gpt-5.6-sol", capability: "text", protocol: "chat-completion" }),
            expect.objectContaining({ model: "gpt-image-2", capability: "image", protocol: "openai-image" }),
            expect.objectContaining({ model: "brand-new-upstream-model", capability: "text", protocol: "chat-completion" }),
            expect.objectContaining({ model: "hy-image-v3", capability: "image", protocol: "openai-image" }),
        ]));
        expect(resolveModelRequestConfig(normalized, "beeftv::gpt-image-2").interfaceType).toBe("openai-image");
        expect(resolveModelRequestConfig(normalized, "beeftv::gpt-5.6-sol").interfaceType).toBe("chat-completion");
    });

    test("repairs stale chat protocols on known BeefTV image models without changing custom routes", () => {
        const make = (baseUrl: string) => createModelChannel({ id: "test", baseUrl, apiKey: "synthetic-key", models: ["gpt-image-2"], modelProfiles: [{ model: "gpt-image-2", capability: "text", protocol: "chat-completion" }] });
        const official = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [make("https://beeftv.app")] } }).config;
        expect(selectableModelsByCapability(official, "image")).toEqual(["test::gpt-image-2"]);
        expect(resolveModelRequestConfig(official, "test::gpt-image-2").interfaceType).toBe("openai-image");
        const custom = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [make("https://studio.example")] } }).config;
        expect(resolveModelRequestConfig(custom, "test::gpt-image-2").interfaceType).toBe("chat-completion");
    });

    test("maps BeefTV speech and music to audio without treating ASR as chat or TTS", () => {
        const catalog: ChannelModelCatalogItem[] = [
            { id: "gpt-5.6-sol", modelType: "text", supportedEndpointTypes: ["openai"] },
            { id: "gpt-image-2", modelType: "image", supportedEndpointTypes: ["image-generation"] },
            { id: "seedance-2.0", modelType: "video", supportedEndpointTypes: ["openai-video"] },
            { id: "minimax-speech-2.8-hd", supportedEndpointTypes: ["openai"] },
            { id: "minimax-speech-2.8-turbo", supportedEndpointTypes: ["openai"] },
            { id: "minimax-music-v3.0", supportedEndpointTypes: ["openai"] },
            { id: "hy-asr-3.0-preview", supportedEndpointTypes: ["openai"] },
        ];
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            pinned: true,
            baseUrl: "https://beeftv.app",
            models: catalog.map((item) => item.id),
            modelProfiles: [
                { model: "minimax-speech-2.8-hd", capability: "text", protocol: "chat-completion" },
                { model: "hy-asr-3.0-preview", capability: "text", protocol: "chat-completion" },
            ],
        });
        const merged = { ...channel, modelProfiles: mergeFetchedChannelModelProfiles(channel, catalog) };
        const normalized = normalizeConfigSnapshot({
            config: { ...defaultConfig, channels: [merged], imageModel: "beeftv::gpt-image-2", videoModel: "beeftv::seedance-2.0", textModel: "beeftv::gpt-5.6-sol" },
        }).config;

        expect(selectableModelsByCapability(normalized, "audio").map((model) => model.split("::").pop())).toEqual([
            "minimax-speech-2.8-hd",
            "minimax-speech-2.8-turbo",
            "minimax-music-v3.0",
        ]);
        expect(selectableModelsByCapability(normalized, "text").map((model) => model.split("::").pop())).toEqual(["gpt-5.6-sol"]);
        expect(selectableModelsByCapability(normalized, "image").map((model) => model.split("::").pop())).toEqual(["gpt-image-2"]);
        expect(selectableModelsByCapability(normalized, "video").some((model) => model.includes("seedance-2.0"))).toBe(true);
        expect(normalized.audioModel).toContain("minimax-speech-2.8-hd");
        expect(resolveModelRequestConfig(normalized, "beeftv::minimax-speech-2.8-hd").interfaceType).toBe("openai-audio");
        expect(resolveModelRequestConfig(normalized, "beeftv::minimax-music-v3.0").interfaceType).toBe("openai-audio");
        expect(merged.modelProfiles?.find((item) => item.model === "hy-asr-3.0-preview")?.protocol).toBeUndefined();
        expect(merged.modelProfiles?.find((item) => item.model === "hy-asr-3.0-preview")?.capability).toBeUndefined();
    });

    test("preserves explicit custom-channel profiles on speech-named and ASR-named models", () => {
        const channel = createModelChannel({
            id: "studio",
            name: "工作室渠道",
            baseUrl: "https://api.example.com",
            models: ["speech-helper", "hy-asr-3.0-preview", "classr-notes"],
            modelProfiles: [
                { model: "speech-helper", capability: "image", protocol: "openai-image" },
                { model: "hy-asr-3.0-preview", capability: "text", protocol: "chat-completion" },
                { model: "classr-notes", capability: "text", protocol: "openai-response" },
            ],
        });
        const profiles = mergeFetchedChannelModelProfiles(channel, [
            { id: "speech-helper", supportedEndpointTypes: ["openai"] },
            { id: "hy-asr-3.0-preview", supportedEndpointTypes: ["openai"] },
            { id: "classr-notes", supportedEndpointTypes: ["openai"] },
        ]);
        expect(profiles).toEqual(expect.arrayContaining([
            expect.objectContaining({ model: "speech-helper", capability: "image", protocol: "openai-image" }),
            expect.objectContaining({ model: "hy-asr-3.0-preview", capability: "text", protocol: "chat-completion" }),
            expect.objectContaining({ model: "classr-notes", capability: "text", protocol: "openai-response" }),
        ]));
    });

    test("preserves an explicitly configured BeefTV text protocol", () => {
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.app",
            models: ["custom-text-model"],
            modelProfiles: [{ model: "custom-text-model", capability: "text", protocol: "openai-response" }],
        });
        const normalized = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [channel], textModel: "beeftv::custom-text-model" } }).config;

        expect(normalized.channels[0]?.modelProfiles).toEqual(expect.arrayContaining([
            expect.objectContaining({ model: "custom-text-model", capability: "text", protocol: "openai-response" }),
        ]));
        expect(resolveModelRequestConfig(normalized, "beeftv::custom-text-model").interfaceType).toBe("openai-response");
    });

    test("projects Manifest video workflow parameters without inventing a size capability", () => {
        const profile = defaultModelCapabilityConfig("autodl-comfyui", "minimax_h3_zm_u24", [
            {
                value: "autodl-comfyui",
                label: "AutoDL ComfyUI 视频",
                capability: "video",
                create: "POST /api/v1/comfyui/comfyui_workflow/{{model}}",
                contentType: "application/json",
                media: "url",
                workflows: [
                    {
                        id: "minimax_h3_zm_u24",
                        label: "H3 ZM U24 多参考视频",
                        providerId: "autodl-comfyui",
                        capability: "video",
                        parameters: [
                            { name: "prompt", type: "string", required: true, mapping: "prompt" },
                            { name: "duration", type: "integer", mapping: "duration", min: 1, max: 15, description: "视频时长 1~15 秒" },
                            { name: "resolution", type: "string", mapping: "resolution", values: ["480p竖", "768p竖", "480p横", "768p横", "480p(1:1)", "768p(1:1)"] },
                        ],
                        defaults: { duration: 5, resolution: "768p竖" },
                    },
                ],
            },
        ]).video!;

        expect(profile.ratios).toEqual([]);
        expect(profile.defaultRatio).toBe("");
        expect(profile.resolutions).toEqual(["480p竖", "768p竖", "480p横", "768p横", "480p(1:1)", "768p(1:1)"]);
        expect(profile.defaultResolution).toBe("768p竖");
        expect(profile.duration).toEqual({ selection: "range", min: 1, max: 15, step: 1, default: 5 });
    });

    test("applyFetchedChannelModelCatalog updates custom-gateway versioned capabilities unless user customized", () => {
        const defaultCap = defaultModelCapabilityConfig("newapi", "wan3");
        const userCap = defaultModelCapabilityConfig("newapi", "wan3-user");
        userCap.video!.duration = { selection: "range", min: 1, max: 25, step: 1, default: 8 };
        const channel = createModelChannel({
            id: "custom-gateway",
            name: "Custom Gateway",
            baseUrl: "https://provider.example/v1",
            models: ["wan3", "wan3-user"],
            modelProfiles: [
                { model: "wan3", capability: "video", protocol: "newapi", capabilityConfig: defaultCap },
                { model: "wan3-user", capability: "video", protocol: "newapi", capabilitySource: "user", capabilityConfig: userCap },
            ],
        });

        const refreshed = applyFetchedChannelModelCatalog(channel, {
            models: ["wan3", "wan3-user"],
            catalog: [
                { id: "wan3", modelType: "video", options: { durationSeconds: [{ value: "5" }, { value: "10" }] } },
                { id: "wan3-user", modelType: "video", options: { durationSeconds: [{ value: "5" }, { value: "10" }] } },
            ],
        });

        const wan3 = refreshed.modelProfiles?.find((item) => item.model === "wan3");
        const wan3User = refreshed.modelProfiles?.find((item) => item.model === "wan3-user");
        expect(wan3?.capabilityConfig?.video?.duration).toEqual({ selection: "enum", values: [5, 10], default: 5 });
        expect(wan3User?.capabilitySource).toBe("user");
        expect(wan3User?.capabilityConfig?.video?.duration.max).toBe(25);
    });

    test("preserves user-edited capability config across catalog merge and continuous duration max", () => {
        const customCap = defaultModelCapabilityConfig("newapi", "wan3");
        customCap.video!.duration = { selection: "range", min: 1, max: 30, step: 1, default: 5, continuous: true, fractionalMin: 1 };
        const channel = createModelChannel({
            id: "custom-compatible",
            name: "Custom Compatible",
            baseUrl: "https://provider.example/v1",
            models: ["wan3"],
            modelProfiles: [{ model: "wan3", capability: "video", protocol: "newapi", capabilitySource: "user", capabilityConfig: customCap }],
        });

        const merged = mergeFetchedChannelModelProfiles(channel, [
            { id: "wan3", displayName: "Wan 3.0 Video", modelType: "video", supportedEndpointTypes: ["openai-video"], options: { durationSeconds: [{ value: "5" }, { value: "10" }, { value: "15" }] } },
        ]);

        expect(merged[0]?.displayName).toBe("Wan 3.0 Video");
        expect(merged[0]?.capabilitySource).toBe("user");
        expect(merged[0]?.capabilityConfig?.video?.duration.max).toBe(30);
        expect(videoDurationOptions(merged[0]!.capabilityConfig!.video!)).toContain(30);

        const changedCapability = mergeFetchedChannelModelProfiles(channel, [
            { id: "wan3", modelType: "text", supportedEndpointTypes: ["openai"] },
        ]);
        expect(changedCapability[0]?.capability).toBe("text");
        expect(changedCapability[0]?.capabilitySource).toBeUndefined();
        expect(changedCapability[0]?.capabilityConfig).toBeUndefined();
    });

    test("preserves six public capabilities without expanding compatibility IDs", async () => {
        apiClient.request = (async () => ({
            data: {
                code: 0,
                data: {
                    models: [
                        { id: "image-fast", displayName: "Image Fast", modelType: "image" },
                        { id: "image-quality", displayName: "Image Quality", modelType: "image" },
                        { ...omniCatalog, compatibilityMap: [{ modelId: "omni_portrait_10s" }] },
                        { id: "veo-lite", displayName: "Veo Lite", modelType: "video" },
                        { id: "veo-fast", displayName: "Veo Fast", modelType: "video" },
                        { id: "veo-quality", displayName: "Veo Quality", modelType: "video" },
                    ],
                },
            },
        })) as typeof apiClient.request;
        const channel = createModelChannel({ baseUrl: "https://flow.example", apiKey: "synthetic-test-key", models: [] });

        const result = await fetchChannelModels(channel, true);

        expect(result.models).toHaveLength(6);
        expect(result.models).toContain("omni");
        expect(result.models).not.toContain("omni_portrait_10s");
        expect(result.catalog.find((item) => item.id === "omni")).toEqual(omniCatalog);
        expect(result.catalog.find((item) => item.id === "omni")).not.toHaveProperty("compatibilityMap");
    });

    test("preserves OpenAI-compatible capability metadata during direct model discovery", async () => {
        axios.request = (async () => ({
            data: {
                data: [
                    { id: "image-v1", display_name: "Image V1", model_type: "image", supported_endpoint_types: ["openai-image"] },
                    { id: "video-v1", display_name: "Video V1", model_type: "video", supported_endpoint_types: ["openai-video"] },
                ],
            },
        })) as typeof axios.request;
        const channel = createModelChannel({ baseUrl: "https://provider.example", apiKey: "synthetic-test-key", models: [] });

        const result = await fetchChannelModels(channel);

        expect(result.models).toEqual(["image-v1", "video-v1"]);
        expect(result.catalog).toEqual([
            expect.objectContaining({ id: "image-v1", modelType: "image", supportedEndpointTypes: ["openai-image"] }),
            expect.objectContaining({ id: "video-v1", modelType: "video", supportedEndpointTypes: ["openai-video"] }),
        ]);
    });

    test("refresh application preserves discovered capabilities in the saved channel", () => {
        const channel = createModelChannel({ id: "beeftv", name: "BeefTV", baseUrl: "https://beeftv.app", models: ["old-model"] });
        const next = applyFetchedChannelModelCatalog(channel, {
            models: ["seedance-2.5"],
            catalog: [{ id: "seedance-2.5", displayName: "Seedance 2.5", modelType: "video", supportedEndpointTypes: ["openai"] }],
        });

        expect(next.models).toEqual(["seedance-2.5"]);
        expect(next.modelProfiles).toEqual([expect.objectContaining({ model: "seedance-2.5", capability: "video" })]);
    });

    test("maps Omni metadata to friendly video/NewAPI configuration with 8/10 seconds and both ratios", () => {
        const config = configForCatalog([omniCatalog]);
        const model = "flow::omni";
        const profile = config.channels[0]!.modelProfiles![0]!;

        expect(modelDisplayName(config, model)).toBe("Omni Flash");
        expect(selectableModelsByCapability(config, "video")).toEqual([model]);
        expect(selectableModelsByCapability(config, "text")).toEqual([]);
        expect(resolveModelRequestConfig(config, model).interfaceType).toBe("newapi");
        expect(profile.capabilityConfig?.video).toMatchObject({
            duration: { selection: "enum", values: [8, 10], default: 10 },
            ratios: ["16:9", "9:16"],
            defaultRatio: "16:9",
            resolutions: [],
            defaultResolution: "",
        });
    });

    test("does not infer a protocol from endpoint-only video metadata", () => {
        const catalog: ChannelModelCatalogItem = {
            id: "endpoint-video",
            supportedEndpointTypes: ["openai-video"],
        };
        const config = configForCatalog([catalog], { videoSeconds: "6", size: "16:9", vquality: "720" });

        expect(config.channels[0]!.modelProfiles).toEqual([]);
    });

    test("preserves a manually configured capability profile when a catalog only returns an ID", () => {
        const channel = createModelChannel({
            id: "manual",
            name: "Manual",
            baseUrl: "https://manual.example",
            apiKey: "synthetic-test-key",
            apiFormat: "openai",
            models: ["manual-video"],
        });
        const capabilityConfig = defaultModelCapabilityConfig("newapi", "manual-video");
        capabilityConfig.video!.resolutions = ["1440p"];
        capabilityConfig.video!.defaultResolution = "1440p";
        channel.modelProfiles = [{ model: "manual-video", displayName: "Manual Video", capability: "video", protocol: "newapi", billingMode: "fixed_request", unitPriceMicrocredits: 0, capabilityConfig }];

        const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "manual-video" }]);

        expect(profiles[0]?.capabilityConfig).toEqual(capabilityConfig);
        expect(profiles[0]?.displayName).toBe("Manual Video");
    });

    test("preserves an ID-only manual model profile when the per-model protocol is missing", () => {
        const channel = createModelChannel({
            id: "manual-text-channel",
            name: "Manual Text Channel",
            baseUrl: "https://manual.example",
            apiKey: "synthetic-test-key",
            apiFormat: "openai",
            interfaceType: "chat-completion",
            models: ["manual-video"],
        });
        const capabilityConfig = defaultModelCapabilityConfig("newapi", "manual-video");
        capabilityConfig.video!.resolutions = ["1440p"];
        capabilityConfig.video!.defaultResolution = "1440p";
        const existing = {
            model: "manual-video",
            displayName: "Manual Video",
            capability: "video" as const,
            billingMode: "per_second" as const,
            unitPriceMicrocredits: 4321,
            inputTokenPriceMicrocredits: 11,
            outputTokenPriceMicrocredits: 22,
            cachedTokenPriceMicrocredits: 3,
            capabilityConfig,
        };
        channel.modelProfiles = [existing];

        const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "manual-video", displayName: "Catalog Video" }]);

        expect(profiles[0]).toEqual({ ...existing, displayName: "Catalog Video" });
    });

    test("uses modelType only for capability and preserves an existing manual protocol and profile", () => {
        const channel = createModelChannel({
            id: "manual-partial",
            name: "Manual Partial",
            baseUrl: "https://manual.example",
            apiKey: "synthetic-test-key",
            apiFormat: "openai",
            interfaceType: "chat-completion",
            models: ["video-x"],
        });
        const capabilityConfig = defaultModelCapabilityConfig("gemini-veo", "video-x");
        capabilityConfig.video!.resolutions = ["1440p"];
        capabilityConfig.video!.defaultResolution = "1440p";
        channel.modelProfiles = [{ model: "video-x", capability: "video", protocol: "gemini-veo", billingMode: "per_second", unitPriceMicrocredits: 7654, capabilityConfig }];

        const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "video-x", modelType: "video" }]);

        expect(profiles).toEqual(channel.modelProfiles);
    });

    test("preserves an ID-only manual video model profile when both protocol sources are missing", () => {
        const channel = createModelChannel({
            id: "manual-no-protocol",
            name: "Manual No Protocol",
            baseUrl: "https://manual.example",
            apiKey: "synthetic-test-key",
            apiFormat: "openai",
            models: ["manual-video"],
        });
        const capabilityConfig = defaultModelCapabilityConfig("newapi", "manual-video");
        capabilityConfig.video!.resolutions = ["1440p"];
        capabilityConfig.video!.defaultResolution = "1440p";
        const existing = {
            model: "manual-video",
            displayName: "Manual Video",
            capability: "video" as const,
            billingMode: "per_second" as const,
            unitPriceMicrocredits: 8765,
            inputTokenPriceMicrocredits: 31,
            outputTokenPriceMicrocredits: 47,
            cachedTokenPriceMicrocredits: 5,
            capabilityConfig,
        };
        channel.modelProfiles = [existing];

        const profiles = mergeFetchedChannelModelProfiles(channel, [{ id: "manual-video", displayName: "Catalog Video" }]);

        expect(profiles).toEqual([{ ...existing, displayName: "Catalog Video" }]);
    });

    test("does not show a synthetic 720P label in the Canvas summary when the model declares no resolutions", () => {
        const config = configForCatalog([omniCatalog], { videoSeconds: "10", size: "16:9", vquality: "720" });

        const html = renderToStaticMarkup(React.createElement(CanvasVideoSettingsPopover, { config, onConfigChange: () => undefined }));

        expect(html).toContain("16:9 · 10s");
        expect(html).not.toContain("720P");
    });

    test("does not show size controls when the video capability declares no ratios", () => {
        const config = configForCatalog([omniCatalog], { videoSeconds: "10", size: "16:9", vquality: "1080" });
        const profile = config.channels[0]!.modelProfiles![0]!.capabilityConfig!.video!;
        profile.ratios = [];
        profile.defaultRatio = "";
        profile.resolutions = ["1080p"];
        profile.defaultResolution = "1080p";

        const summaryHtml = renderToStaticMarkup(React.createElement(CanvasVideoSettingsPopover, { config, onConfigChange: () => undefined }));
        const panelHtml = renderToStaticMarkup(React.createElement(VideoSettingsPanel, { config, onConfigChange: () => undefined, theme: canvasThemes.dark }));

        expect(summaryHtml).toContain("1080P · 10s");
        expect(summaryHtml).not.toContain("16:9");
        expect(panelHtml).not.toContain("尺寸");
    });

    test("shows video resolution and ratio controls without a pixel size readout", () => {
        const config = configForCatalog([omniCatalog], { videoSeconds: "10", size: "16:9", vquality: "1080" });
        const profile = config.channels[0]!.modelProfiles![0]!.capabilityConfig!.video!;
        profile.resolutions = ["720p", "1080p", "2160p"];
        profile.defaultResolution = "720p";

        const panelHtml = renderToStaticMarkup(React.createElement(VideoSettingsPanel, { config, onConfigChange: () => undefined, theme: canvasThemes.dark }));

        expect(panelHtml).toContain("1080P");
        expect(panelHtml).toContain("16:9");
        expect(panelHtml).not.toContain(">W</span>");
        expect(panelHtml).not.toContain(">H</span>");
    });

    test("shows the public display name in channel model settings instead of only the internal ID", () => {
        const config = configForCatalog([omniCatalog]);

        const html = renderToStaticMarkup(React.createElement(App, null, React.createElement(ChannelModelSettings, { channel: config.channels[0]!, onChange: () => undefined })));

        expect(html).toContain("Omni Flash");
    });

    test("builds the creation catalog only from public backend models and user channels", () => {
        const platform = createModelChannel({
            id: "public-logical-models",
            name: "平台模型",
            scope: "system",
            apiKey: "system",
            models: ["frontend-image"],
            modelProfiles: [{ model: "frontend-image", capability: "image", billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
        });
        const custom = createModelChannel({
            id: "custom-channel",
            name: "我的渠道",
            baseUrl: "https://custom.example.com",
            apiKey: "synthetic-test-key",
            models: ["custom-image-v1"],
        });
        const normalized = normalizeConfigSnapshot({
            config: {
                ...defaultConfig,
                channels: [platform, custom, createModelChannel({ id: "default", name: "默认渠道", apiKey: "", models: ["gpt-image-2"] })],
                models: ["default::gpt-image-2", "ghost-image"],
                imageModels: ["default::gpt-image-2", "ghost-image"],
                imageModel: "default::gpt-image-2",
            },
        }).config;
        const staleSnapshot = { ...normalized, models: [...normalized.models, "ghost-image"], imageModels: [...normalized.imageModels, "ghost-image"] };

        expect(selectableModelsByCapability(staleSnapshot, "image")).toEqual(["public-logical-models::frontend-image", "custom-channel::custom-image-v1"]);
        expect(staleSnapshot.channels.some((channel) => channel.id === "default")).toBe(false);
        expect(selectableModelsByCapability(staleSnapshot, "image")).not.toContain("default::gpt-image-2");
        expect(selectableModelsByCapability(staleSnapshot, "image")).not.toContain("ghost-image");
    });

    test("preserves server-declared versioned image and video capabilities and pricing on custom channels", async () => {
        const image = defaultModelCapabilityConfig("openai-image", "custom-img-pro").image!;
        image.references.maxImages = 6;
        image.references.maxImageBytes = 0;
        image.quality = { supported: true, values: ["ultra"], default: "ultra" };
        image.maxOutputs = 4;
        image.fixedOutputs = 4;

        const video = defaultModelCapabilityConfig("newapi", "custom-vid-pro").video!;
        video.references.maxImages = 8;
        video.references.maxVideos = 2;
        video.references.maxAudios = 1;
        video.resolutions = ["1080p"];
        video.defaultResolution = "1080p";
        const pricing = {
            currency: "CNY" as const,
            mode: "tokens" as const,
            rates: { "1080p": { output: 50, reference_video: 30 } },
        };

        axios.request = (async () => ({
            data: {
                data: [
                    {
                        id: "custom-img-pro",
                        display_name: "Custom Image Pro",
                        model_type: "image",
                        supported_endpoint_types: ["image-generation"],
                        image_capabilities: image,
                        image_capabilities_version: "gw-img-v1",
                    },
                    {
                        id: "custom-vid-pro",
                        display_name: "Custom Video Pro",
                        supported_endpoint_types: ["openai-video"],
                        video_capabilities: video,
                        video_capabilities_version: "gw-vid-v1",
                        video_pricing: pricing,
                    },
                ],
            },
        })) as typeof axios.request;

        const channel = createModelChannel({
            id: "custom-gw",
            name: "Custom Gateway",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "synthetic-test-key",
            models: [],
        });

        const discovered = await fetchChannelModels(channel);
        const applied = applyFetchedChannelModelCatalog(channel, discovered);
        const normalized = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [applied] } }).config;

        expect(selectableModelsByCapability(normalized, "image")).toContain("custom-gw::custom-img-pro");
        expect(selectableModelsByCapability(normalized, "video")).toContain("custom-gw::custom-vid-pro");
        expect(modelCapabilityConfigFor(normalized, "custom-gw::custom-img-pro").image).toEqual(image);
        expect(modelCapabilityConfigFor(normalized, "custom-gw::custom-vid-pro").video).toEqual(video);

        const profiles = normalized.channels[0]!.modelProfiles!;
        expect(profiles.find((p) => p.model === "custom-img-pro")?.imageCapabilitiesVersion).toBe("gw-img-v1");
        expect(profiles.find((p) => p.model === "custom-vid-pro")?.videoCapabilitiesVersion).toBe("gw-vid-v1");
        expect(profiles.find((p) => p.model === "custom-vid-pro")?.videoPricing).toEqual(pricing);
    });

    test("hasDeclaredModelCapability 仅把带真实 capabilityConfig 的 user 标记视为用户显式限制", () => {
        const channel = createModelChannel({
            id: "byok-custom",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "synthetic-test-key",
            models: ["vid-default", "vid-user", "vid-empty-user"],
            modelProfiles: [
                { model: "vid-default", capability: "video", protocol: "newapi", capabilityConfig: defaultModelCapabilityConfig("newapi", "vid-default") },
                { model: "vid-user", capability: "video", protocol: "newapi", capabilitySource: "user", capabilityConfig: defaultModelCapabilityConfig("newapi", "vid-user") },
                { model: "vid-empty-user", capability: "video", protocol: "newapi", capabilitySource: "user" },
            ],
        });
        const config: AiConfig = { ...defaultConfig, channels: [channel], models: channel.models.map((m) => `byok-custom::${m}`) };
        expect(hasDeclaredModelCapability(config, "byok-custom::vid-default", "video")).toBe(false);
        expect(hasDeclaredModelCapability(config, "byok-custom::vid-user", "video")).toBe(true);
        expect(hasDeclaredModelCapability(config, "byok-custom::vid-empty-user", "video")).toBe(false);
    });

    test("official openai-videos models resolve to POST /v1/videos instead of showing missing protocol", async () => {
        apiClient.request = (async () => {
            throw new Error("offline");
        }) as typeof apiClient.request;
        const fallback = await fetchPluginProviderCatalog("user.custom-channel");
        expect(fallback.find((item) => item.value === "newapi")?.aliases).toEqual(["openai-video", "openai-videos"]);

        setRuntimeProtocolDefinitions(fallback);
        expect(runtimeProtocolDefinitions().length).toBeGreaterThan(0);

        const official = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.cn",
            credentialRef: "beeftv",
            models: ["happywan", "happywan-prime"],
            modelProfiles: [
                { model: "happywan", displayName: "HappyWan", capability: "video", protocol: "openai-videos" },
                { model: "happywan-prime", displayName: "HappyWan Prime", capability: "video", protocol: "openai-videos" },
            ],
        });

        const html = renderToStaticMarkup(React.createElement(App, null, React.createElement(ChannelModelSettings, { compact: true, channel: official, onChange: () => undefined })));
        expect(html).toContain("HappyWan");
        expect(html).toContain("HappyWan Prime");
        expect(html).toContain("POST /v1/videos");
        expect(html).not.toContain("还没选接口格式");
    });

});
