import { expect, test } from "bun:test";
import { assistantModelOptions, resolveAssistantModel } from "@/lib/assistant-model";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "@/stores/use-config-store";
import { mergeManagedBeefTVCatalog } from "@/pages/settings/channel-settings-pane";
import {
    assistantHistoryLoadErrorMessage,
    assistantSessionActionErrorMessage,
    turnMutatedModelConfig,
} from "@/pages/canvas/canvas-assistant-recovery";
import { ApiError } from "@/services/api/request";

const textModels = ["deepseek-v4.1-flash", "deepseek-v4-pro", "glm-5.3-flash", "gpt-6-astra", "claude-opus-5-5", "gemini-3.8-flash", "qwen3.8-flash"];
const channel = createModelChannel({
    id: "beeftv",
    pinned: true,
    models: [...textModels, "seedream-5", "unsupported-text"],
    modelProfiles: [
        ...textModels.map(model => ({ model, capability: "text" as const, protocol: "chat-completion" as const })),
        { model: "seedream-5", capability: "image", protocol: "openai-image" },
        { model: "unsupported-text", capability: "text", protocol: "unsupported" },
    ],
});
const config = { ...defaultConfig, channels: [channel], textModel: "beeftv::qwen3.8-flash" };

test("assistant follows a custom default text model without modelProfiles", () => {
    const custom = createModelChannel({ id: "newapi-local", apiFormat: "openai", models: ["deepseek-v4-flash:free", "unclassified-model"] });
    for (const textModel of ["deepseek-v4-flash:free", "newapi-local::deepseek-v4-flash:free"]) {
        const c = { ...defaultConfig, channels: [custom], textModel };
        expect(assistantModelOptions(c)).toEqual(["newapi-local::deepseek-v4-flash:free"]);
        expect(resolveAssistantModel(c)).toBe("newapi-local::deepseek-v4-flash:free");
        expect(resolveAssistantModel({ ...c, assistantModel: "newapi-local::unclassified-model" })).toBe("");
    }
});

test("models-only fallback keeps channel and explicit profile restrictions", () => {
    const custom = createModelChannel({ id: "custom", models: ["local-text"] });
    const c = { ...defaultConfig, channels: [custom], textModel: "custom::local-text" };
    for (const update of [
        { enabled: false }, { scope: "system" as const }, { pinned: true }, { credentialRef: "managed" },
        { interfaceType: "openai-image" },
        { modelProfiles: [{ model: "local-text", capability: "image" as const, protocol: "openai-image" }] },
        { modelProfiles: [{ model: "local-text", capability: "text" as const, protocol: "unsupported" }] },
    ]) {
        expect(resolveAssistantModel({ ...c, channels: [{ ...custom, ...update }] })).toBe("");
    }
    for (const update of [
        { apiFormat: "claude" as const },
        { apiFormat: "gemini" as const },
        { interfaceType: "responses" },
        { interfaceType: "gemini-generate-content" },
        { modelProfiles: [{ model: "local-text", capability: "text" as const, protocol: "gemini-generate-content" as const }] },
        { modelProfiles: [{ model: "local-text", capability: "text" as const, protocol: "google-gemini-generate-content" as const }] },
        { modelProfiles: [{ model: "local-text", capability: "text" as const, protocol: "anthropic-messages" as const }] },
        { modelProfiles: [{ model: "local-text", capability: "text" as const, protocol: "claude-messages" as const }] },
        { apiFormat: "gemini" as const, modelProfiles: [{ model: "local-text", capability: "text" as const }] },
    ]) {
        expect(resolveAssistantModel({ ...c, channels: [{ ...custom, ...update }] })).toBe("custom::local-text");
    }
    expect(resolveAssistantModel({
        ...c,
        channels: [{ ...custom, apiFormat: "vertex" as never, modelProfiles: [{ model: "local-text", capability: "text" as const }] }],
    })).toBe("");
});

test("managed assistant list follows all catalog text models with supported protocols", () => {
    expect(assistantModelOptions(config)).toEqual(textModels.map(m => `beeftv::${m}`));
    expect(assistantModelOptions({ ...config, channels: [{ ...channel, models: textModels.filter(m => m !== "glm-5.3-flash") }] })).not.toContain("beeftv::glm-5.3-flash");
    expect(resolveAssistantModel(config)).toBe("beeftv::qwen3.8-flash");
    expect(resolveAssistantModel({ ...config, assistantModel: "beeftv::deepseek-v4-pro" })).toBe("beeftv::deepseek-v4-pro");
    expect(resolveAssistantModel({ ...config, assistantModel: "beeftv::seedream-5" })).toBe("");
    expect(resolveAssistantModel({ ...config, assistantModel: "beeftv::unsupported-text" })).toBe("");
    expect(resolveAssistantModel({ ...config, assistantModel: "beeftv::missing", textModel: "beeftv::gpt-6-astra" })).toBe("");
});

test("assistant excludes dedicated media tools even when catalog profiles declare chat", () => {
    const profiles = [
        { model: "visual-reasoning", capability: "text" as const, protocol: "chat-completion", inputModalities: ["text", "image"] },
        { model: "topaz-standard-v2", capability: "text" as const, protocol: "chat-completion" },
        { model: "media-enhance", capability: "text" as const, protocol: "chat-completion", mediaCapabilities: {
            upscale: { operations: ["upscale"], options: [], referenceKinds: ["image" as const], maxOutputs: 1 },
        } },
    ];
    const c = { ...config, channels: [{ ...channel, models: profiles.map(profile => profile.model), modelProfiles: profiles }] };
    expect(assistantModelOptions(c)).toEqual(["beeftv::visual-reasoning"]);
    expect(resolveAssistantModel({ ...c, assistantModel: "beeftv::topaz-standard-v2" })).toBe("");
    expect(resolveAssistantModel({ ...c, assistantModel: "beeftv::media-enhance" })).toBe("");
});

test("custom channels remain unrestricted and explicit missing models do not silently fall back", () => {
    const custom = { ...channel, id: "custom", pinned: false };
    const c = { ...config, channels: [custom], textModel: "custom::qwen3.8-flash" };
    expect(assistantModelOptions(c)).toContain("custom::qwen3.8-flash");
    expect(resolveAssistantModel(c)).toBe("custom::qwen3.8-flash");
    expect(resolveAssistantModel({ ...c, assistantModel: "custom::missing" })).toBe("");
});

test("managed aliases must resolve to an available text profile", () => {
    const alias = { ...channel, models: ["opus-catalog"], modelAliases: { "claude-opus-5-5": "opus-catalog" }, modelProfiles: [{ model: "opus-catalog", capability: "text" as const, protocol: "claude-api" as const }] };
    expect(assistantModelOptions({ ...config, channels: [alias] })).toEqual(["beeftv::opus-catalog"]);
    expect(resolveAssistantModel({ ...config, channels: [alias], assistantModel: "beeftv::claude-opus-5-5" })).toBe("beeftv::opus-catalog");
});

test("managed Gemini can follow the default text model without replacing an explicit assistant choice", () => {
    const gemini = { ...config, textModel: "beeftv::gemini-3.8-flash", assistantModel: "" };
    expect(resolveAssistantModel(gemini)).toBe("beeftv::gemini-3.8-flash");
    expect(resolveAssistantModel({ ...gemini, assistantModel: "beeftv::claude-opus-5-5" })).toBe("beeftv::claude-opus-5-5");
    const removed = { ...channel, models: textModels.filter(model => model !== "gemini-3.8-flash") };
    expect(resolveAssistantModel({ ...gemini, channels: [removed] })).toBe("");
});

test("authorization adopts server default once while ordinary refresh preserves user choice", () => {
    const current = { ...config, assistantModel: "beeftv::claude-opus-5-5" };
    const server = { ...config, assistantModel: "beeftv::gpt-6-astra" };
    expect(mergeManagedBeefTVCatalog(current, server, true).assistantModel).toBe(server.assistantModel);
    expect(mergeManagedBeefTVCatalog(current, server).assistantModel).toBe(current.assistantModel);
});

test("issue #744: raw anthropic apiFormat normalizes to claude across legacy and profiled channels and surfaces non-transient history errors", () => {
    const legacyNormalized = normalizeConfigSnapshot({
        config: {
            channels: [
                channel,
                {
                    id: "relay-claude-legacy",
                    name: "Legacy Relay",
                    baseUrl: "https://relay.example.test/v1",
                    apiKey: "sk-test",
                    apiFormat: "anthropic" as never,
                    models: ["claude-sonnet-4-5"],
                },
            ],
            textModel: "beeftv::qwen3.8-flash",
        },
    }).config;
    const relayCh = legacyNormalized.channels.find((item) => item.id === "relay-claude-legacy");
    expect(relayCh?.apiFormat).toBe("claude");
    expect(assistantModelOptions(legacyNormalized)).toContain("relay-claude-legacy::claude-sonnet-4-5");
    expect(resolveAssistantModel({ ...legacyNormalized, assistantModel: "relay-claude-legacy::claude-sonnet-4-5" })).toBe("relay-claude-legacy::claude-sonnet-4-5");

    const profiledNormalized = normalizeConfigSnapshot({
        config: {
            channels: [
                {
                    id: "relay-claude",
                    name: "Profiled Relay",
                    baseUrl: "https://relay.example.test/v1",
                    apiKey: "sk-test",
                    apiFormat: "Anthropic" as never,
                    models: ["claude-sonnet-4-5"],
                    modelProfiles: [{ model: "claude-sonnet-4-5", capability: "text" }],
                },
            ],
        },
    }).config;
    expect(profiledNormalized.channels[0]?.apiFormat).toBe("claude");
    expect(assistantModelOptions(profiledNormalized)).toEqual(["relay-claude::claude-sonnet-4-5"]);
    expect(resolveAssistantModel({ ...profiledNormalized, assistantModel: "relay-claude::claude-sonnet-4-5" })).toBe("relay-claude::claude-sonnet-4-5");

    expect(turnMutatedModelConfig([{ tool: "workspace.channel.upsert", summary: "" }])).toBe(true);
    expect(turnMutatedModelConfig([{ tool: "workspace_channel_upsert", summary: "" }])).toBe(true);
    expect(turnMutatedModelConfig([{ tool: "canvas.node.update", summary: "" }])).toBe(false);

    expect(assistantSessionActionErrorMessage(new ApiError("busy", { status: 409, reason: "session_busy" }), "fallback")).toContain("正在处理的对话");
    expect(assistantSessionActionErrorMessage(new ApiError("down", { status: 503, reason: "host_unreachable" }), "fallback")).toContain("重启助手");

    expect(
        assistantHistoryLoadErrorMessage(
            new ApiError("宿主返回数据过大，请新建对话或精简历史后重试", { status: 502, reason: "bad_gateway" }),
            false,
        ),
    ).toBe("宿主返回数据过大，请新建对话或精简历史后重试");
    expect(
        assistantHistoryLoadErrorMessage(new ApiError("timeout", { status: 504, reason: "host_timeout" }), false),
    ).toBe("timeout");
    expect(assistantHistoryLoadErrorMessage(new Error("offline"), false)).toBe("没能读取对话。请重新读取。");
    expect(assistantHistoryLoadErrorMessage(new Error("offline"), true)).toBe("没能读取对话，已有内容仍然保留。请重新读取。");
});
