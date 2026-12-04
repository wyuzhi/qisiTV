import { describe, expect, test } from "bun:test";

import { isDedicatedMediaToolCapability, sanitizeMediaCapabilities, type MediaCapabilities } from "@/lib/media-capabilities";
import { applyFetchedChannelModelCatalog } from "@/lib/channel-model-catalog";
import { findDeclaredMediaTool } from "@/lib/seed-audio-tools";
import { findCloudDepthCaptureTool, isCloudDepthCaptureNode, videoReferenceForDepthNode } from "@/lib/canvas/canvas-cloud-depth-capture";
import { isDepthCaptureResultNode } from "@/lib/canvas/canvas-depth-capture";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { createModelChannel, defaultConfig, useConfigStore, type AiConfig } from "@/stores/use-config-store";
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
});
