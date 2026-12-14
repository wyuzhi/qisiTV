import { describe, expect, test } from "bun:test";

import { isDedicatedMediaToolCapability, sanitizeMediaCapabilities, type MediaCapabilities } from "@/lib/media-capabilities";
import { applyFetchedChannelModelCatalog, sanitizeChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { findDeclaredMediaTool } from "@/lib/seed-audio-tools";
import { findCloudDepthCaptureTool, isCloudDepthCaptureNode, videoReferenceForDepthNode } from "@/lib/canvas/canvas-cloud-depth-capture";
import { isDepthCaptureResultNode } from "@/lib/canvas/canvas-depth-capture";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot, selectableModelsByCapability, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const depthCap: MediaCapabilities = {
    video: {
        operations: ["depth_capture"],
        options: [],
        referenceKinds: ["video"],
        maxOutputs: 1,
        outputFormats: ["mp4"],
    },
};

describe("Cloud video depth capture capability discovery and node classification", () => {
    test("depth_capture dedicated tool is excluded from regular video model pickers", () => {
        expect(isDedicatedMediaToolCapability(depthCap)).toBe(true);
        const sanitized = sanitizeMediaCapabilities({
            video: {
                operations: ["depth_capture"],
                options: [],
                reference_kinds: ["video"],
                max_outputs: 1,
                output_formats: ["mp4"],
            },
        });
        expect(sanitized?.video?.operations).toEqual(["depth_capture"]);
        expect(isDedicatedMediaToolCapability(sanitized)).toBe(true);
    });

    test("findCloudDepthCaptureTool discovers tool by server media_capabilities without hardcoding model IDs", () => {
        const channel = createModelChannel({
            id: "beeftv",
            name: "BeefTV",
            baseUrl: "https://beeftv.cn",
            interfaceType: "openai-videos",
            models: ["any-depth-model-id"],
            modelProfiles: [
                {
                    model: "any-depth-model-id",
                    mediaCapabilitiesVersion: "v1",
                    mediaCapabilities: depthCap,
                },
            ],
        });
        const config: AiConfig = { ...defaultConfig, channels: [channel] };

        const declared = findDeclaredMediaTool(config, "video", "depth_capture");
        expect(declared?.modelOption).toBe("beeftv::any-depth-model-id");
        expect(declared?.modelId).toBe("any-depth-model-id");

        // Available only when channel config is ready.
        expect(findCloudDepthCaptureTool(config, () => true)?.modelOption).toBe("beeftv::any-depth-model-id");
        expect(findCloudDepthCaptureTool(config, () => false)).toBeNull();

        // Disabled channel falls back to local depth capture (null).
        const disabledConfig: AiConfig = {
            ...config,
            channels: [{ ...channel, enabled: false }],
        };
        expect(findCloudDepthCaptureTool(disabledConfig, () => true)).toBeNull();
    });

    test("cloud depth capture nodes and local depth capture nodes stay cleanly separated", () => {
        const cloudNode: CanvasNodeData = {
            id: "cloud-depth-1",
            type: CanvasNodeType.Video,
            title: "clip · 深度动作捕捉",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: {
                status: "loading",
                taskType: "canvas_video",
                depthSourceNodeId: "src-1",
                generatedFromNodeId: "src-1",
            },
        };
        const localNode: CanvasNodeData = {
            id: "local-depth-1",
            type: CanvasNodeType.Video,
            title: "clip · 深度动作捕捉",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: {
                status: "loading",
                taskType: "depth_capture",
                depthSourceNodeId: "src-1",
            },
        };

        expect(isCloudDepthCaptureNode(cloudNode)).toBe(true);
        expect(isDepthCaptureResultNode(cloudNode)).toBe(false);

        expect(isCloudDepthCaptureNode(localNode)).toBe(false);
        expect(isDepthCaptureResultNode(localNode)).toBe(true);

        const ref = videoReferenceForDepthNode({
            id: "src-1",
            type: CanvasNodeType.Video,
            title: "Source Clip",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { storageKey: "resource:res_123", mimeType: "video/mp4", durationMs: 3000 },
        });
        expect(ref?.storageKey).toBe("resource:res_123");
        expect(ref?.url).toContain("res_123");
    });

    test("real official beeftv channel without interfaceType prepares video-depth-anything-small-beeftv without error", async () => {
        const officialChannel = createModelChannel({
            id: "beeftv",
            name: "BeefTV 官方算力",
            baseUrl: "https://beeftv.cn",
            credentialRef: "beeftv",
            pinned: true,
            scope: "user",
            models: [],
            modelProfiles: [],
        });
        delete officialChannel.interfaceType;

        const synced = applyFetchedChannelModelCatalog(officialChannel, {
            models: ["video-depth-anything-small-beeftv"],
            catalog: [
                {
                    id: "video-depth-anything-small-beeftv",
                    supportedEndpointTypes: ["openai-video"],
                    mediaCapabilitiesVersion: "v1",
                    mediaCapabilities: depthCap,
                },
            ],
        });
        const config: AiConfig = { ...defaultConfig, channels: [synced] };
        const tool = findCloudDepthCaptureTool(config, useConfigStore.getState().isAiConfigReady);
        expect(tool?.modelOption).toBe("beeftv::video-depth-anything-small-beeftv");

        const prepared = await prepareBackendGenerationTask({
            projectId: "proj-1",
            mode: "video",
            prompt: "",
            config: { ...config, model: tool!.modelOption, videoModel: tool!.modelOption },
            referenceVideos: [
                {
                    id: "v1",
                    name: "shot.mp4",
                    type: "video/mp4",
                    url: "https://media.example.com/shot.mp4",
                    storageKey: "resource:res_video_1",
                },
            ],
            metadata: {
                source: "canvas",
                nodeId: "depth-node-1",
                sourceNodeId: "src-node-1",
                videoOperation: "depth_capture",
            },
        });
        expect(prepared.type).toBe("canvas_video");
        expect(prepared.input?.metadata).toMatchObject({ videoOperation: "depth_capture" });
    });

    test("custom channel pointing to beeftv excludes video-depth-anything-small-beeftv from video picker and heals stale profiles", () => {
        const rawCatalogItem = sanitizeChannelModelCatalogItem({
            id: "video-depth-anything-small-beeftv",
            displayName: "Video Depth Anything Small",
            supportedEndpointTypes: ["openai-video"],
            mediaCapabilitiesVersion: "v1",
            mediaCapabilities: {
                video: {
                    operations: ["depth_capture"],
                    options: null,
                    reference_kinds: ["video"],
                    max_outputs: 1,
                    output_formats: ["mp4"],
                },
            },
        });
        expect(rawCatalogItem?.mediaCapabilities?.video?.operations).toEqual(["depth_capture"]);
        expect(rawCatalogItem?.mediaCapabilities?.video?.options).toEqual([]);

        const staleCustomChannel = createModelChannel({
            id: "custom-beeftv",
            name: "自定义 BeefTV",
            baseUrl: "https://beeftv.cn",
            apiKey: "sk-custom",
            models: ["video-depth-anything-small-beeftv", "wan3.0-video"],
            modelProfiles: [
                {
                    model: "video-depth-anything-small-beeftv",
                    displayName: "Video Depth Anything Small",
                    capability: "video",
                    protocol: "openai-videos",
                },
                {
                    model: "wan3.0-video",
                    displayName: "Wan 3.0",
                    capability: "video",
                    protocol: "openai-videos",
                },
            ],
        });

        const synced = applyFetchedChannelModelCatalog(staleCustomChannel, {
            models: ["video-depth-anything-small-beeftv", "wan3.0-video"],
            catalog: [
                rawCatalogItem!,
                {
                    id: "wan3.0-video",
                    displayName: "Wan 3.0",
                    supportedEndpointTypes: ["openai-video"],
                },
            ],
        });
        const normalized = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [synced] } }).config;
        expect(selectableModelsByCapability(normalized, "video")).toEqual(["custom-beeftv::wan3.0-video"]);
        expect(findDeclaredMediaTool(normalized, "video", "depth_capture")).toBeNull();

        // Even when a custom channel precedes official BeefTV, managed tool discovery still picks official BeefTV.
        const managedBeefTV = applyFetchedChannelModelCatalog(
            createModelChannel({
                id: "beeftv",
                name: "BeefTV 官方算力",
                baseUrl: "https://beeftv.cn",
                credentialRef: "beeftv",
                models: [],
                modelProfiles: [],
            }),
            {
                models: ["video-depth-anything-small-beeftv"],
                catalog: [rawCatalogItem!],
            },
        );
        const combined = normalizeConfigSnapshot({ config: { ...defaultConfig, channels: [synced, managedBeefTV] } }).config;
        expect(findDeclaredMediaTool(combined, "video", "depth_capture")?.modelOption).toBe(
            "beeftv::video-depth-anything-small-beeftv",
        );
    });
});
