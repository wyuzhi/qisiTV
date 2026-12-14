import assert from "node:assert/strict";
import test from "node:test";
import { resolveAssistantSupportedThinkingLevels } from "./assistant-model";
import { sanitizeChannelModelCatalogItem } from "./channel-model-catalog";
import {
    clampAssistantThinkingLevel,
    hasAssistantStreamingOutput,
    normalizeAssistantThinkingLevels,
} from "@/services/api/agent-assistant-types";
import type { AiConfig } from "@/stores/use-config-store";

const baseConfig = (): AiConfig => ({
    channels: [
        {
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.cn/v1",
            apiKey: "",
            apiFormat: "openai",
            models: ["deepseek-v4-pro", "glm-5.3-flash", "minimax-m4", "legacy-model"],
            modelProfiles: [
                {
                    model: "deepseek-v4-pro",
                    capability: "text",
                    protocol: "chat-completion",
                    reasoningEfforts: ["none", "minimal", "low", "medium", "high"],
                },
                {
                    model: "glm-5.3-flash",
                    capability: "text",
                    protocol: "chat-completion",
                    reasoningEfforts: ["minimal", "low", "medium", "high"],
                },
                {
                    model: "minimax-m4",
                    capability: "text",
                    protocol: "chat-completion",
                },
                {
                    model: "legacy-model",
                    capability: "text",
                    protocol: "chat-completion",
                },
            ],
        },
    ],
    textModel: "beeftv::deepseek-v4-pro",
    assistantModel: "beeftv::deepseek-v4-pro",
} as unknown as AiConfig);

test("sanitizeChannelModelCatalogItem parses both object options and string arrays", () => {
    const objItem = sanitizeChannelModelCatalogItem({
        id: "deepseek-v4-pro",
        reasoning_efforts: [
            { id: "none", value: "none", label: "关闭" },
            { id: "low", value: "low", label: "轻量" },
            { id: "high", value: "high", label: "深度" },
        ],
    });
    assert.deepEqual(objItem?.reasoningEfforts, ["none", "low", "high"]);

    const arrItem = sanitizeChannelModelCatalogItem({
        id: "glm-5.3-flash",
        reasoningEfforts: ["high", "minimal", "low", "medium"],
    });
    assert.deepEqual(arrItem?.reasoningEfforts, ["minimal", "low", "medium", "high"]);
});

test("prefers matching hostModel supportedThinkingLevels from Pi, falls back to server catalog on model switch", () => {
    const config = baseConfig();

    assert.deepEqual(
        resolveAssistantSupportedThinkingLevels(config, "beeftv::minimax-m4", {
            id: "minimax-m4",
            channelId: "beeftv",
            channelName: "BeefTV",
            supportedThinkingLevels: ["off"],
        }),
        ["off"],
    );

    assert.deepEqual(
        resolveAssistantSupportedThinkingLevels(config, "beeftv::glm-5.3-flash", {
            id: "minimax-m4",
            channelId: "beeftv",
            channelName: "BeefTV",
            supportedThinkingLevels: ["off"],
        }),
        ["minimal", "low", "medium", "high"],
    );

    assert.deepEqual(
        resolveAssistantSupportedThinkingLevels(config, "beeftv::legacy-model", null),
        ["off", "minimal", "low", "medium", "high"],
    );
});

test("normalizeAssistantThinkingLevels and clampAssistantThinkingLevel match Pi semantics", () => {
    assert.deepEqual(normalizeAssistantThinkingLevels(["off", "high", "max"]), ["off", "high"]);
    assert.equal(clampAssistantThinkingLevel("off", ["minimal", "low", "medium", "high"]), "minimal");
    assert.equal(clampAssistantThinkingLevel("low", ["off", "high"]), "high");
    assert.equal(clampAssistantThinkingLevel("high", ["off", "low"]), "low");
});

test("hasAssistantStreamingOutput counts active reasoning text so slow-streaming proxy hint does not false-trigger", () => {
    assert.equal(hasAssistantStreamingOutput("", []), false);
    assert.equal(hasAssistantStreamingOutput("", [{ id: "r1", text: "", status: "streaming" }]), false);
    assert.equal(hasAssistantStreamingOutput("", [{ id: "r1", text: "正在分析镜头节奏…", status: "streaming" }]), true);
    assert.equal(hasAssistantStreamingOutput("好的", []), true);
});
