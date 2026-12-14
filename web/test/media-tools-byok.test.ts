import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasMediaToolModelField } from "@/components/canvas/canvas-media-tool-model-field";
import { resolveAudioModelBundle } from "@/lib/audio-mode-bundle";
import { canvasThemes } from "@/lib/canvas-theme";
import { applyFetchedChannelModelCatalog, mergeFetchedChannelModelProfiles } from "@/lib/channel-model-catalog";
import { mediaOperationsForCapability, protocolSupportsMediaOperation, type ModelProtocolDefinition } from "@/lib/model-protocols";
import { findDeclaredMediaTool, listDeclaredMediaTools } from "@/lib/seed-audio-tools";
import { backendProviderConfig } from "@/services/api/generation-task";
import { toProviderDefinitions } from "@/services/api/plugin-catalog";
import { createModelChannel, defaultConfig, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

describe("Media tools BYOK discovery, catalog projection, and model picker", () => {
    test("toProviderDefinitions filters declared operations per capability", () => {
        const defs = toProviderDefinitions({
            id: "custom-media-suite",
            version: "1.0.0",
            name: "Custom Media Suite",
            vendor: "Community",
            categories: ["audio", "video"],
            scopes: ["user.custom-channel", "canvas"],
            operations: ["stem_separation", "video_dubbing", "video_translation", "depth_capture"],
            enabled: true,
        });
        const audioDef = defs.find((d) => d.capability === "audio");
        const videoDef = defs.find((d) => d.capability === "video");
        expect(audioDef?.operations).toEqual(["stem_separation", "video_dubbing"]);
        expect(videoDef?.operations).toEqual(["video_translation", "depth_capture"]);
        expect(mediaOperationsForCapability(["stem_separation", "video_translation"], "video")).toEqual(["video_translation"]);
        expect(protocolSupportsMediaOperation("custom-media-suite", "audio", "stem_separation", defs)).toBe(true);
        expect(protocolSupportsMediaOperation("custom-media-suite", "video", "stem_separation", defs)).toBe(false);
        expect(protocolSupportsMediaOperation("custom-media-suite", "video", "video_translation", defs)).toBe(true);
    });

    test("listDeclaredMediaTools prioritizes official BeefTV, then compatible managed-media-v1, then BYOK protocol plugin, without cross-capability leakage", () => {
        const stemCap = {
            audio: {
                operations: ["stem_separation"],
                referenceKinds: ["audio" as const],
                options: ["output_format", "sample_rate"],
                maxOutputs: 4,
            },
        };
        const defs: ModelProtocolDefinition[] = [
            {
                value: "byok-suite",
                label: "BYOK Media Suite",
                capability: "audio",
                create: "POST /v1/stems",
                contentType: "application/json",
                media: "Community · 1.0.0",
                enabled: true,
                operations: ["stem_separation"],
            },
            {
                value: "byok-suite",
                label: "BYOK Media Suite",
                capability: "video",
                create: "POST /v1/translate",
                contentType: "application/json",
                media: "Community · 1.0.0",
                enabled: true,
                operations: ["video_translation"],
            },
        ];
        const pluginChannel = createModelChannel({
            id: "custom-plugin",
            name: "自建媒体套件",
            baseUrl: "https://media.example.com",
            apiKey: "sk-suite",
            interfaceType: "byok-suite",
            models: ["demucs-v4", "translate-v2"],
            modelProfiles: [
                { model: "demucs-v4", displayName: "Demucs v4", capability: "audio", protocol: "byok-suite" },
                { model: "translate-v2", displayName: "Translate v2", capability: "video", protocol: "byok-suite" },
            ],
        });
        const compatibleChannel = createModelChannel({
            id: "custom-gateway",
            name: "兼容网关",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "sk-gw",
            models: ["gw-stem-v1"],
            modelProfiles: [
                {
                    model: "gw-stem-v1",
                    displayName: "Gateway Stem",
                    capability: "" as unknown as "audio",
                    mediaCapabilities: stemCap,
                    mediaCapabilitiesVersion: "v1",
                    mediaProtocolVersion: "managed-media-v1",
                },
            ],
        });
        // Non-compatible custom channel (no mediaProtocolVersion) must NOT match.
        const incompatibleCustom = createModelChannel({
            id: "plain-custom",
            name: "普通中转",
            baseUrl: "https://plain.example.com/v1",
            apiKey: "sk-plain",
            models: ["plain-stem"],
            modelProfiles: [
                {
                    model: "plain-stem",
                    capability: "" as unknown as "audio",
                    mediaCapabilities: stemCap,
                    mediaCapabilitiesVersion: "v1",
                },
            ],
        });
        const officialChannel = createModelChannel({
            id: "beeftv",
            name: "官方算力",
            pinned: true,
            credentialRef: "beeftv",
            baseUrl: "https://beeftv.cn/v1",
            models: ["seed-audio-stem"],
            modelProfiles: [
                {
                    model: "seed-audio-stem",
                    displayName: "Seed Audio 分轨",
                    capability: "" as unknown as "audio",
                    mediaCapabilities: stemCap,
                    mediaCapabilitiesVersion: "2026-12-01",
                },
            ],
        });

        const config: AiConfig = {
            ...defaultConfig,
            channels: [pluginChannel, incompatibleCustom, compatibleChannel, officialChannel],
        };
        const audioMatches = listDeclaredMediaTools(config, "audio", "stem_separation", defs);
        expect(audioMatches.map((m) => m.modelOption)).toEqual([
            "beeftv::seed-audio-stem",
            "custom-gateway::gw-stem-v1",
            "custom-plugin::demucs-v4",
        ]);
        expect(audioMatches.map((m) => m.source)).toEqual(["managed", "compatible-media-v1", "protocol-plugin"]);
        expect(audioMatches.map((m) => m.isManagedBeefTV)).toEqual([true, false, false]);
        expect(findDeclaredMediaTool(config, "audio", "stem_separation", defs)?.modelOption).toBe("beeftv::seed-audio-stem");

        // Video model on multi-capability plugin appears only in video_translation, never audio stem_separation.
        const videoMatches = listDeclaredMediaTools(config, "video", "video_translation", defs);
        expect(videoMatches.map((m) => m.modelOption)).toEqual(["custom-plugin::translate-v2"]);
    });

    test("mergeFetchedChannelModelProfiles & applyFetchedChannelModelCatalog handle compatible managed-media-v1 addition, revocation, and interface isolation", () => {
        const customChannel = createModelChannel({
            id: "custom-compat",
            name: "兼容算力网关",
            baseUrl: "https://compat.example.com/v1",
            apiKey: "sk-compat",
            interfaceType: "newapi",
        });
        const profiles = mergeFetchedChannelModelProfiles(customChannel, [
            {
                id: "video-depth-anything-small-beeftv",
                displayName: "Depth Anything",
                mediaCapabilitiesVersion: "2026-12-01",
                mediaProtocolVersion: "managed-media-v1",
                mediaCapabilities: {
                    video: { operations: ["depth_capture"], referenceKinds: ["video"], options: [], maxOutputs: 1 },
                },
            },
            {
                id: "opaque-depth-no-protocol",
                mediaCapabilitiesVersion: "2026-12-01",
                mediaCapabilities: {
                    video: { operations: ["depth_capture"], referenceKinds: ["video"], options: [], maxOutputs: 1 },
                },
            },
        ]);
        const compatProfile = profiles.find((p) => p.model === "video-depth-anything-small-beeftv");
        const plainProfile = profiles.find((p) => p.model === "opaque-depth-no-protocol");
        expect(compatProfile?.capability).toBe("" as unknown as "video");
        expect(compatProfile?.mediaCapabilitiesVersion).toBe("2026-12-01");
        expect(compatProfile?.mediaProtocolVersion).toBe("managed-media-v1");
        expect(plainProfile?.capability).toBe("" as unknown as "video");
        expect(plainProfile?.mediaCapabilitiesVersion).toBeUndefined();
        expect(plainProfile?.mediaProtocolVersion).toBeUndefined();

        const channelWithCompat = { ...customChannel, models: ["video-depth-anything-small-beeftv"], modelProfiles: profiles };
        const config: AiConfig = {
            ...defaultConfig,
            model: "custom-compat::video-depth-anything-small-beeftv",
            channels: [channelWithCompat],
        };
        const resolved = resolveModelRequestConfig(config, config.model);
        expect(resolved.mediaProtocolVersion).toBe("managed-media-v1");
        expect(resolved.interfaceType).toBeUndefined();
        const providerCfg = backendProviderConfig(config);
        expect(providerCfg.mediaProtocolVersion).toBe("managed-media-v1");
        expect(providerCfg.interfaceType).toBeUndefined();

        // Revoking media_protocol on refresh strips stale mediaProtocolVersion & mediaCapabilitiesVersion.
        const refreshed = applyFetchedChannelModelCatalog(channelWithCompat, {
            models: ["video-depth-anything-small-beeftv"],
            catalog: [
                {
                    id: "video-depth-anything-small-beeftv",
                    displayName: "Depth Anything",
                    mediaCapabilitiesVersion: "2026-12-01",
                    mediaCapabilities: {
                        video: { operations: ["depth_capture"], referenceKinds: ["video"], options: [], maxOutputs: 1 },
                    },
                },
            ],
        });
        const revoked = refreshed.modelProfiles?.find((p) => p.model === "video-depth-anything-small-beeftv");
        expect(revoked?.mediaProtocolVersion).toBeUndefined();
        expect(revoked?.mediaCapabilitiesVersion).toBeUndefined();
    });

    test("resolveAudioModelBundle requires managed-media-v1 on non-managed custom channels", () => {
        const audioCap = {
            audio: {
                operations: ["synthesize", "stem_separation"],
                referenceKinds: ["audio" as const],
                options: ["output_format"],
                maxOutputs: 4,
            },
        };
        const unverifiedCustom = createModelChannel({
            id: "custom-unverified",
            name: "未声明协议中转",
            baseUrl: "https://plain.example.com/v1",
            apiKey: "sk-plain",
            models: ["seed-audio-1.5"],
            modelProfiles: [
                { model: "seed-audio-1.5", capability: "audio", mediaCapabilitiesVersion: "v1", mediaCapabilities: audioCap },
            ],
        });
        expect(resolveAudioModelBundle({ ...defaultConfig, channels: [unverifiedCustom] }, "custom-unverified::seed-audio-1.5")).toBeNull();

        const verifiedCustom = createModelChannel({
            ...unverifiedCustom,
            id: "custom-verified",
            modelProfiles: [
                {
                    model: "seed-audio-1.5",
                    capability: "audio",
                    mediaCapabilitiesVersion: "v1",
                    mediaProtocolVersion: "managed-media-v1",
                    mediaCapabilities: audioCap,
                },
            ],
        });
        const bundle = resolveAudioModelBundle({ ...defaultConfig, channels: [verifiedCustom] }, "custom-verified::seed-audio-1.5");
        expect(bundle?.stemSeparation?.source).toBe("compatible-media-v1");
        expect(bundle?.stemSeparation?.isManagedBeefTV).toBe(false);
    });

    test("CanvasMediaToolModelField renders read-only summary for single option and dropdown for multiple options", () => {
        const theme = canvasThemes.dark;
        const single = renderToStaticMarkup(
            createElement(CanvasMediaToolModelField, {
                tools: [
                    {
                        modelOption: "beeftv::seed-stem",
                        modelId: "seed-stem",
                        modelLabel: "Seed Audio 分轨",
                        channelId: "beeftv",
                        channelName: "官方算力",
                        isManagedBeefTV: true,
                        source: "managed",
                        capability: { operations: ["stem_separation"], referenceKinds: ["audio"], options: [], maxOutputs: 4 },
                    },
                ],
                selectedModelOption: "beeftv::seed-stem",
                onSelectModelOption: () => {},
                toolLabel: "音频分轨",
                theme,
            }),
        );
        expect(single).toContain("处理模型");
        expect(single).toContain("官方算力 · Seed Audio 分轨");
        expect(single).toContain("seed-stem");

        const empty = renderToStaticMarkup(
            createElement(CanvasMediaToolModelField, {
                tools: [],
                selectedModelOption: "",
                onSelectModelOption: () => {},
                toolLabel: "音频分轨",
                theme,
            }),
        );
        expect(empty).toContain("自定义渠道 / 协议插件");

        const multiple = renderToStaticMarkup(
            createElement(CanvasMediaToolModelField, {
                tools: [
                    {
                        modelOption: "beeftv::seed-stem",
                        modelId: "seed-stem",
                        modelLabel: "Seed Audio 分轨",
                        channelId: "beeftv",
                        channelName: "官方算力",
                        isManagedBeefTV: true,
                        source: "managed",
                        capability: { operations: ["stem_separation"], referenceKinds: ["audio"], options: [], maxOutputs: 4 },
                    },
                    {
                        modelOption: "custom-plugin::demucs-v4",
                        modelId: "demucs-v4",
                        modelLabel: "Demucs v4",
                        channelId: "custom-plugin",
                        channelName: "自建分轨服务",
                        isManagedBeefTV: false,
                        source: "protocol-plugin",
                        capability: { operations: ["stem_separation"], referenceKinds: ["audio"], options: [], maxOutputs: 8 },
                    },
                ],
                selectedModelOption: "custom-plugin::demucs-v4",
                onSelectModelOption: () => {},
                toolLabel: "音频分轨",
                theme,
            }),
        );
        expect(multiple).toContain("处理模型");
        expect(multiple).toContain("自定义渠道");
        expect(multiple).toContain("ant-select");
    });
});
