import { afterEach, describe, expect, test } from "bun:test";

import { buildNodeGenerationContext, compileNodeGenerationReferences, hydrateNodeGenerationContext, resolveCanvasNodeGenerationPreview } from "@/components/canvas/canvas-node-generation";
import { clearExternalAssetSnapshots, rememberExternalAssetSnapshot, scopedExternalAssetSourceId } from "@/hooks/use-external-asset-sources";
import { externalAssetToInsertPayload } from "@/lib/canvas/asset-insert-payload";
import { buildCanvasAgentMentionReferences } from "@/lib/canvas/canvas-resource-references";
import { buildVideoGenerationMetadata, clearInPlaceMediaOutputMetadata, generationReferenceUrls, resolveStoredReferenceImages } from "@/lib/canvas/canvas-project-generation-metadata";
import { resolveAssistantExternalChatReferences, resolveCanvasReferenceForAssistant } from "@/services/assistant-attachments";
import type { PluginInstallation } from "@/lib/plugins/plugin-types";
import {
    evaluateProviderExternalAssetCompatibility,
    parseExternalAssetScheme,
    protocolPassthroughMediaSchemes,
    type ProviderExternalAssetRef,
} from "@/lib/provider-external-assets";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { createModelChannel, defaultConfig, encodeChannelModel, type AiConfig } from "@/stores/use-config-store";
import { usePluginStore } from "@/stores/use-plugin-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

const YSDUI_PLUGIN_INSTALLATION: PluginInstallation = {
    id: "beeftv-plugin-ysdui",
    name: "银盛云枢壹算",
    version: "1.1.0",
    source: "builtin",
    enabled: true,
    manifest: {
        schema: "beeftv.plugin/v3",
        id: "beeftv-plugin-ysdui",
        name: "银盛云枢壹算",
        version: "1.1.0",
        contributes: {
            providers: [
                {
                    id: "ysdui-video",
                    name: "银盛云枢壹算 Video",
                    protocol: "ysdui-video",
                    capabilities: ["video"],
                    passthroughMediaSchemes: ["asset"],
                },
                {
                    id: "ysdui-image",
                    name: "银盛云枢壹算 Image",
                    protocol: "ysdui-image",
                    capabilities: ["image"],
                },
            ],
        },
    },
};

const YSDUI_EXTERNAL_REF: ProviderExternalAssetRef = {
    uri: "asset://asset-ysd-portrait-001",
    protocols: ["ysdui-video"],
    sourceId: "ysdui-library",
    sourceName: "银盛云枢壹算素材库",
};

function makeChannelConfig(options: {
    id: string;
    name: string;
    interfaceType: string;
    model: string;
    baseUrl: string;
    capability: "video" | "image";
    credentialRef?: string;
}): AiConfig {
    const channel = createModelChannel({
        id: options.id,
        name: options.name,
        baseUrl: options.baseUrl,
        apiKey: options.credentialRef ? "" : "sk-test-ysdui",
        credentialRef: options.credentialRef,
        interfaceType: options.interfaceType,
        models: [options.model],
        modelProfiles: [{
            model: options.model,
            capability: options.capability,
            protocol: options.interfaceType,
            billingMode: "fixed_request",
            unitPriceMicrocredits: 1,
            ...(options.capability === "video"
                ? {
                      capabilityConfig: {
                          video: {
                              operations: ["text_to_video", "image_to_video", "reference_to_video"],
                              defaultOperation: "text_to_video",
                              references: { maxImages: 9, maxVideos: 3, maxAudios: 3 },
                              durations: { values: [5, 10], default: 5 },
                              ratios: ["16:9", "9:16"],
                              defaultRatio: "16:9",
                              resolutions: ["720p", "1080p"],
                              defaultResolution: "720p",
                          },
                      },
                  }
                : {}),
        }],
    });
    const encoded = encodeChannelModel(channel.id, options.model);
    return {
        ...defaultConfig,
        channels: [channel],
        model: encoded,
        videoModel: options.capability === "video" ? encoded : defaultConfig.videoModel,
        baseUrl: channel.baseUrl,
        interfaceType: channel.interfaceType,
    };
}

afterEach(() => {
    clearExternalAssetSnapshots();
    usePluginStore.setState({ installations: [] });
});

describe("provider external asset compatibility", () => {
    test("parses valid custom schemes and rejects reserved or malformed URIs", () => {
        expect(parseExternalAssetScheme("asset://asset-20260401-abc")).toBe("asset");
        expect(parseExternalAssetScheme("qasset://org/item_01")).toBe("qasset");
        expect(parseExternalAssetScheme("https://cdn.example.com/a.png")).toBeNull();
        expect(parseExternalAssetScheme("file:///etc/passwd")).toBeNull();
        expect(parseExternalAssetScheme("data:image/png;base64,abc")).toBeNull();
        expect(parseExternalAssetScheme("asset://bad/../escape")).toBeNull();
        expect(parseExternalAssetScheme("asset://bad?token=1")).toBeNull();
    });

    test("resolves passthrough schemes from enabled plugin manifests and built-in video routes", () => {
        expect(protocolPassthroughMediaSchemes("ysdui-video", [YSDUI_PLUGIN_INSTALLATION])).toEqual(["asset"]);
        expect(protocolPassthroughMediaSchemes("ysdui-image", [YSDUI_PLUGIN_INSTALLATION])).toEqual([]);
        expect(protocolPassthroughMediaSchemes("volcengine-ark-video", [])).toEqual(["asset"]);

        const disabled = { ...YSDUI_PLUGIN_INSTALLATION, enabled: false };
        expect(protocolPassthroughMediaSchemes("ysdui-video", [disabled])).toEqual([]);
    });

    test("allows compatible channel and blocks cross-channel or BeefTV official compute", () => {
        const ok = evaluateProviderExternalAssetCompatibility(
            YSDUI_EXTERNAL_REF,
            { interfaceType: "ysdui-video", isManagedBeefTV: false },
            [YSDUI_PLUGIN_INSTALLATION],
            "林晚晚（女主播）",
        );
        expect(ok).toEqual({ ok: true, uri: "asset://asset-ysd-portrait-001", scheme: "asset" });

        const managed = evaluateProviderExternalAssetCompatibility(
            YSDUI_EXTERNAL_REF,
            { interfaceType: "ysdui-video", isManagedBeefTV: true },
            [YSDUI_PLUGIN_INSTALLATION],
            "林晚晚（女主播）",
        );
        expect(managed.ok).toBe(false);
        if (!managed.ok) expect(managed.message).toContain("BeefTV 官方算力");

        const wrongProtocol = evaluateProviderExternalAssetCompatibility(
            YSDUI_EXTERNAL_REF,
            { interfaceType: "kling-video", isManagedBeefTV: false },
            [YSDUI_PLUGIN_INSTALLATION],
            "林晚晚（女主播）",
        );
        expect(wrongProtocol.ok).toBe(false);
        if (!wrongProtocol.ok) expect(wrongProtocol.message).toContain("仅支持在对应渠道的兼容模型下使用");

        const undeclaredScheme = evaluateProviderExternalAssetCompatibility(
            { uri: "asset://asset-generic-1", sourceName: "第三方素材库" },
            { interfaceType: "ysdui-image", isManagedBeefTV: false },
            [YSDUI_PLUGIN_INSTALLATION],
            "场景图",
        );
        expect(undeclaredScheme.ok).toBe(false);
        if (!undeclaredScheme.ok) expect(undeclaredScheme.message).toContain("当前模型渠道不支持该来源");
    });
});

describe("canvas mixed local + external provider references", () => {
    test("combines connected local image node, connected external node, and direct @[external:...] mention", async () => {
        const externalMentionId = "ysdui-library:asset-ysd-prop-002";
        const propRef: ProviderExternalAssetRef = {
            uri: "asset://asset-ysd-prop-002",
            protocols: ["ysdui-video"],
            sourceId: "ysdui-library",
            sourceName: "银盛云枢壹算素材库",
        };
        rememberExternalAssetSnapshot({
            id: externalMentionId,
            title: "银盛咖啡杯道具",
            kind: "image",
            previewUrl: "https://cdn.ysdui.example/prop.jpg",
            providerAsset: propRef,
        });

        const localNode: CanvasNodeData = {
            id: "node-local-scene",
            type: CanvasNodeType.Image,
            title: "本地咖啡馆背景",
            position: { x: 0, y: 0 },
            width: 300,
            height: 200,
            metadata: {
                storageKey: "resource:res-local-bg",
                content: "https://localhost/resources/res-local-bg",
                mimeType: "image/png",
            },
        };
        const externalNode: CanvasNodeData = {
            id: "node-ext-actor",
            type: CanvasNodeType.Image,
            title: "林晚晚（女主播）",
            position: { x: 0, y: 240 },
            width: 300,
            height: 200,
            metadata: {
                providerAsset: YSDUI_EXTERNAL_REF,
                mimeType: "image/jpeg",
            },
        };
        const videoNode: CanvasNodeData = {
            id: "node-video",
            type: CanvasNodeType.Video,
            title: "视频生成",
            position: { x: 420, y: 120 },
            width: 360,
            height: 240,
            metadata: {
                prompt: `让 @[node:node-ext-actor] 在 @[node:node-local-scene] 中拿起 @[external:${externalMentionId}] 微笑`,
                externalAssetReferences: {
                    [externalMentionId]: {
                        id: externalMentionId,
                        title: "银盛咖啡杯道具",
                        kind: "image",
                        previewUrl: "https://cdn.ysdui.example/prop.jpg",
                        providerAsset: propRef,
                    },
                },
            },
        };
        const nodes = [localNode, externalNode, videoNode];
        const connections: CanvasConnection[] = [
            { id: "conn-1", fromNodeId: localNode.id, toNodeId: videoNode.id },
            { id: "conn-2", fromNodeId: externalNode.id, toNodeId: videoNode.id },
        ];

        const preview = resolveCanvasNodeGenerationPreview(
            videoNode,
            "video",
            videoNode.metadata!.prompt!,
            nodes,
            connections,
            [],
        );
        expect(preview.preflightError).toBe("");
        expect(preview.inputSummary.imageCount).toBe(3);
        expect(preview.providerExternalReferences.map((item) => item.providerAsset.uri)).toEqual([
            "asset://asset-ysd-portrait-001",
            "asset://asset-ysd-prop-002",
        ]);

        const baseContext = buildNodeGenerationContext(
            videoNode.id,
            nodes,
            connections,
            videoNode.metadata!.prompt!,
            [],
            true,
            { preserveMediaBindings: true },
        );
        const hydrated = await hydrateNodeGenerationContext(baseContext, "proj-1", undefined, "video");
        const ysduiConfig = makeChannelConfig({
            id: "ysdui",
            name: "银盛云枢壹算",
            interfaceType: "ysdui-video",
            model: "doubao-seedance-2-0",
            baseUrl: "https://ysdui.example.com/v1",
            capability: "video",
        });
        const compiled = compileNodeGenerationReferences(hydrated, ysduiConfig, "reference_to_video");
        expect(compiled.prompt).toBe("让 @图片2 在 @图片1 中拿起 @图片3 微笑");
        expect(compiled.referenceImages).toHaveLength(3);
        expect(compiled.referenceImages[0]?.storageKey).toBe("resource:res-local-bg");
        expect(compiled.referenceImages[1]?.providerAsset?.uri).toBe("asset://asset-ysd-portrait-001");
        expect(compiled.referenceImages[2]?.providerAsset?.uri).toBe("asset://asset-ysd-prop-002");

        usePluginStore.setState({ installations: [YSDUI_PLUGIN_INSTALLATION] });
        const taskInput = await prepareBackendGenerationTask({
            mode: "video",
            prompt: compiled.prompt,
            config: ysduiConfig,
            referenceImages: compiled.referenceImages,
        });
        const sentImages = (taskInput.input as { referenceImages?: Array<{ url?: string; storageKey?: string; providerAsset?: ProviderExternalAssetRef }> }).referenceImages || [];
        expect(sentImages).toHaveLength(3);
        expect(sentImages[0]?.storageKey).toBe("resource:res-local-bg");
        expect(sentImages[1]?.url).toBe("asset://asset-ysd-portrait-001");
        expect(sentImages[1]?.storageKey).toBeUndefined();
        expect(sentImages[1]?.providerAsset?.protocols).toEqual(["ysdui-video"]);
        expect(sentImages[2]?.url).toBe("asset://asset-ysd-prop-002");
        expect(sentImages[2]?.storageKey).toBeUndefined();
        expect(sentImages[2]?.providerAsset?.protocols).toEqual(["ysdui-video"]);

        const otherChannelConfig = makeChannelConfig({
            id: "beeftv",
            name: "BeefTV 官方",
            interfaceType: "seedance-videos-compatible",
            model: "seedance-2.0",
            baseUrl: "https://api.beeftv.app/v1",
            capability: "video",
            credentialRef: "beeftv-official",
        });
        await expect(
            prepareBackendGenerationTask({
                mode: "video",
                prompt: compiled.prompt,
                config: otherChannelConfig,
                referenceImages: compiled.referenceImages,
            }),
        ).rejects.toThrow("BeefTV 官方算力");
    });

    test("classifies direct @[external:...] image mention on video node as reference_to_video rather than first frame", () => {
        const externalMentionId = "ysdui-library:asset-ysd-portrait-001";
        const videoNode: CanvasNodeData = {
            id: "node-video-direct-mention",
            type: CanvasNodeType.Video,
            title: "视频生成",
            position: { x: 0, y: 0 },
            width: 360,
            height: 240,
            metadata: {
                prompt: `让 @[external:${externalMentionId}] 面向镜头微笑`,
                externalAssetReferences: {
                    [externalMentionId]: {
                        id: externalMentionId,
                        title: "林晚晚（女主播）",
                        kind: "image",
                        providerAsset: YSDUI_EXTERNAL_REF,
                    },
                },
            },
        };
        const context = buildNodeGenerationContext(
            videoNode.id,
            [videoNode],
            [],
            videoNode.metadata!.prompt!,
            [],
            true,
            { preserveMediaBindings: true },
        );
        const ysduiConfig = makeChannelConfig({
            id: "ysdui",
            name: "银盛云枢壹算",
            interfaceType: "ysdui-video",
            model: "doubao-seedance-2-0",
            baseUrl: "https://ysdui.example.com/v1",
            capability: "video",
        });
        const videoMeta = buildVideoGenerationMetadata(videoNode, context, ysduiConfig);
        expect(videoMeta.videoEditOperation).toBe("reference_to_video");
        expect(videoMeta.videoStartFrameNodeId).toBeUndefined();
        expect(videoMeta.videoEndFrameNodeId).toBeUndefined();
        expect(generationReferenceUrls(context)).toEqual(["asset://asset-ysd-portrait-001"]);
    });

    test("asset picker payload preserves providerAsset and never silently downgrades to preview URL", async () => {
        const payload = externalAssetToInsertPayload({
            sourceId: "ysdui-library",
            sourceName: "银盛云枢壹算素材库",
            item: {
                id: "actor-01",
                kind: "image",
                title: "林晚晚（女主播）",
                thumbnailUrl: "https://cdn.ysdui.example/thumb.jpg",
                providerAsset: YSDUI_EXTERNAL_REF,
            },
        });
        if (payload.kind !== "image") throw new Error("Expected an image payload");
        expect(payload.providerAsset?.uri).toBe("asset://asset-ysd-portrait-001");
        expect(payload.url).toBe("https://cdn.ysdui.example/thumb.jpg");
        usePluginStore.setState({ installations: [YSDUI_PLUGIN_INSTALLATION] });
        const managedConfig = makeChannelConfig({
            id: "beeftv",
            name: "BeefTV 官方",
            interfaceType: "seedance-videos-compatible",
            model: "seedance-2.0",
            baseUrl: "https://api.beeftv.app/v1",
            capability: "video",
            credentialRef: "beeftv-official",
        });
        await expect(
            prepareBackendGenerationTask({
                mode: "video",
                prompt: "测试",
                config: managedConfig,
                referenceImages: [{ id: "actor-01", name: payload.title, type: "image/png", dataUrl: payload.dataUrl, url: payload.url, providerAsset: payload.providerAsset }],
            }),
        ).rejects.toThrow("BeefTV 官方算力");
    });

    test("never downgrades thumbnail-only non-provider external assets, scopes multi-plugin IDs, and enforces model-scoped assets", async () => {
        expect(() =>
            externalAssetToInsertPayload({
                sourceId: "plugin-a:library",
                sourceName: "外部图库 A",
                item: {
                    id: "thumb-only",
                    kind: "image",
                    title: "只有缩略图的素材",
                    thumbnailUrl: "https://cdn.example.com/thumb.jpg",
                },
            }),
        ).toThrow("缺少可用原文件地址");

        expect(scopedExternalAssetSourceId("plugin-a", "library")).not.toBe(
            scopedExternalAssetSourceId("plugin-b", "library"),
        );

        const modelScoped = evaluateProviderExternalAssetCompatibility(
            { ...YSDUI_EXTERNAL_REF, models: ["doubao-seedance-2-0"] },
            { interfaceType: "ysdui-video", model: "wan3.0-video", isManagedBeefTV: false },
            [YSDUI_PLUGIN_INSTALLATION],
            "林晚晚（女主播）",
        );
        expect(modelScoped.ok).toBe(false);
        if (!modelScoped.ok) expect(modelScoped.message).toContain("不支持当前所选模型");

        expect(await resolveStoredReferenceImages(["resource:local-1", "asset://asset-ysd-portrait-001"])).toBeNull();
    });
});

describe("assistant external asset references", () => {
    test("propagates providerAsset onto buildCanvasAgentMentionReferences and resolves providerAsset-only nodes without throwing", () => {
        const externalNode: CanvasNodeData = {
            id: "node-ext-actor",
            type: CanvasNodeType.Image,
            title: "林晚晚（女主播）",
            position: { x: 0, y: 0 },
            width: 300,
            height: 200,
            metadata: {
                content: "https://cdn.ysdui.example/thumb.jpg",
                providerAsset: YSDUI_EXTERNAL_REF,
            },
        };
        const mentionRefs = buildCanvasAgentMentionReferences([externalNode]);
        expect(mentionRefs).toHaveLength(1);
        expect(mentionRefs[0]?.providerAsset).toEqual(YSDUI_EXTERNAL_REF);
        expect(mentionRefs[0]?.text).toBeUndefined();

        const selection = resolveCanvasReferenceForAssistant(mentionRefs[0]!);
        expect(selection.kind).toBe("external");
        if (selection.kind !== "external") throw new Error("Expected external selection");
        expect(selection.mentionToken).toBe(`@[external:${selection.key}]`);
        expect(selection.snapshot.providerAsset?.uri).toBe("asset://asset-ysd-portrait-001");
    });

    test("resolves valid @[external:...] mentions to canonical AgentChatReference and fails closed on missing or invalid URI", () => {
        const key = "ysdui-library:actor-01";
        const ok = resolveAssistantExternalChatReferences(
            `请用 @[external:${key}] 生成分镜视频`,
            {
                [key]: {
                    id: key,
                    title: "林晚晚（女主播）",
                    kind: "image",
                    previewUrl: "https://cdn.ysdui.example/thumb.jpg",
                    providerAsset: YSDUI_EXTERNAL_REF,
                },
            },
        );
        expect(ok.ok).toBe(true);
        if (!ok.ok) throw new Error(ok.error);
        expect(ok.references).toEqual([
            {
                kind: "external",
                id: `external:${key}`,
                externalAsset: {
                    id: `external:${key}`,
                    title: "林晚晚（女主播）",
                    kind: "image",
                    previewUrl: "https://cdn.ysdui.example/thumb.jpg",
                    providerAsset: YSDUI_EXTERNAL_REF,
                },
            },
        ]);

        const missing = resolveAssistantExternalChatReferences("请用 @[external:ysdui-library:missing] 生成");
        expect(missing.ok).toBe(false);

        const forgedHttp = resolveAssistantExternalChatReferences("请用 @[external:ysdui-library:bad] 生成", {
            "ysdui-library:bad": {
                id: "ysdui-library:bad",
                title: "伪造链接",
                kind: "image",
                providerAsset: { uri: "https://evil.example.com/a.png" },
            },
        });
        expect(forgedHttp.ok).toBe(false);
    });

    test("accepts safe slash segments in external IDs and rejects traversal or malformed slashes", () => {
        const slashKey = "ysdui-library:folder/item-1";
        const ok = resolveAssistantExternalChatReferences(`请用 @[external:${slashKey}] 生成`, {
            [slashKey]: {
                id: slashKey,
                title: "目录中的素材",
                kind: "image",
                providerAsset: YSDUI_EXTERNAL_REF,
            },
        });
        expect(ok.ok).toBe(true);
        if (!ok.ok) throw new Error(ok.error);
        expect(ok.references[0]?.id).toBe(`external:${slashKey}`);

        for (const bad of ["ysdui-library:../escape", "ysdui-library//item", "/leading", "trailing/"]) {
            const res = resolveAssistantExternalChatReferences(`请用 @[external:${bad}] 生成`, {
                [bad]: { id: bad, title: "非法", kind: "image", providerAsset: YSDUI_EXTERNAL_REF },
            });
            expect(res.ok).toBe(false);
        }
    });

    test("clears stale providerAsset on in-place regeneration and prefers local resource storageKey over stale providerAsset", async () => {
        const cleared = clearInPlaceMediaOutputMetadata({
            prompt: "重绘夜景",
            content: "https://cdn.ysdui.example/thumb.jpg",
            providerAsset: YSDUI_EXTERNAL_REF,
        });
        expect(cleared.providerAsset).toBeUndefined();
        expect(cleared.prompt).toBe("重绘夜景");

        usePluginStore.setState({ installations: [YSDUI_PLUGIN_INSTALLATION] });
        const managedConfig = makeChannelConfig({
            id: "beeftv",
            name: "BeefTV 官方",
            interfaceType: "seedance-videos-compatible",
            model: "seedance-2.0",
            baseUrl: "https://api.beeftv.app/v1",
            capability: "video",
            credentialRef: "beeftv-official",
        });
        const taskInput = await prepareBackendGenerationTask({
            mode: "video",
            prompt: "基于已重新生成的本地图和视频继续生成",
            config: managedConfig,
            referenceImages: [{
                id: "img-regenerated",
                name: "本地新图",
                type: "image/png",
                dataUrl: "",
                storageKey: "resource:res-local-regenerated-img",
                providerAsset: YSDUI_EXTERNAL_REF,
            }],
            referenceVideos: [{
                id: "vid-regenerated",
                name: "本地新视频",
                type: "video/mp4",
                url: "/api/resources/res-local-regenerated-vid/file",
                storageKey: "resource:res-local-regenerated-vid",
                providerAsset: YSDUI_EXTERNAL_REF,
            }],
        });
        const payload = taskInput.input as {
            referenceImages?: Array<{ storageKey?: string; providerAsset?: ProviderExternalAssetRef }>;
            referenceVideos?: Array<{ storageKey?: string; providerAsset?: ProviderExternalAssetRef }>;
        };
        expect(payload.referenceImages?.[0]?.storageKey).toBe("resource:res-local-regenerated-img");
        expect(payload.referenceImages?.[0]?.providerAsset).toBeUndefined();
        expect(payload.referenceVideos?.[0]?.storageKey).toBe("resource:res-local-regenerated-vid");
        expect(payload.referenceVideos?.[0]?.providerAsset).toBeUndefined();
    });
});
