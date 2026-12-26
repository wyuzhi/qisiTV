import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ConnectedReferenceShelf } from "@/components/canvas/canvas-node-reference-shelf";
import { canvasThemes } from "@/lib/canvas-theme";
import { canvasVideoOperationPreference } from "@/lib/canvas/canvas-generation-config";
import { buildVideoGenerationMetadata } from "@/lib/canvas/canvas-project-generation-metadata";
import { cleanupRemovedConnectionsReferenceMetadata } from "@/lib/canvas/canvas-reference-replace";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { buildVideoFrameChangePatch, hasConnectedExplicitVideoFrame, resolveVideoReferenceModeState } from "@/lib/canvas/video-reference-mode";
import { createModelChannel, defaultConfig, normalizeConfigSnapshot } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { managedVideoCatalogItem } from "./managed-video-fixture";

const makeImageRefs = (ids: string[]): CanvasResourceReference[] =>
    ids.map((id, index) => ({
        id,
        nodeId: id,
        kind: "image",
        label: `图片${index + 1}`,
        title: `镜头${index + 1}`,
        active: true,
        previewUrl: `https://example.com/${id}.png`,
    }));

describe("Bug 6: first/last frame removal & stale edge cleanup", () => {
    test("cleanupRemovedConnectionsReferenceMetadata cleans stale frame and reference-order metadata on direct, Video->Config edge, and Config node deletion", () => {
        const img1: CanvasNodeData = { id: "img-1", type: CanvasNodeType.Image, title: "图1", position: { x: 0, y: 0 }, width: 200, height: 150, metadata: { content: "/r1" } };
        const img2: CanvasNodeData = { id: "img-2", type: CanvasNodeType.Image, title: "图2", position: { x: 0, y: 200 }, width: 200, height: 150, metadata: { content: "/r2" } };
        const video: CanvasNodeData = {
            id: "vid-1",
            type: CanvasNodeType.Video,
            title: "视频1",
            position: { x: 300, y: 0 },
            width: 300,
            height: 200,
            metadata: {
                videoStartFrameNodeId: "img-1",
                videoEndFrameNodeId: "img-2",
                videoReferenceOrder: ["img-1", "img-2"],
                referenceNodeIds: ["img-1", "img-2"],
            },
        };
        const previousConnections: CanvasConnection[] = [
            { id: "e1", fromNodeId: "img-1", toNodeId: "vid-1" },
            { id: "e2", fromNodeId: "img-2", toNodeId: "vid-1" },
        ];
        const nextConnections = previousConnections.filter((edge) => edge.id !== "e2");

        const cleaned = cleanupRemovedConnectionsReferenceMetadata([img1, img2, video], previousConnections, nextConnections);
        const updatedVideo = cleaned.find((item) => item.id === "vid-1");
        expect(updatedVideo?.metadata?.videoStartFrameNodeId).toBe("img-1");
        expect(updatedVideo?.metadata?.videoEndFrameNodeId).toBeUndefined();
        expect(updatedVideo?.metadata?.videoReferenceOrder).toEqual(["img-1"]);
        expect(updatedVideo?.metadata?.referenceNodeIds).toEqual(["img-1"]);
        expect(video.metadata?.referenceNodeIds).toEqual(["img-1", "img-2"]);

        // Config-backed topology: Video -> Config, img1 -> Config, img2 -> Config.
        const configNode: CanvasNodeData = {
            id: "cfg-1",
            type: CanvasNodeType.Config,
            title: "配置",
            position: { x: 200, y: 100 },
            width: 240,
            height: 160,
            metadata: {
                videoStartFrameNodeId: "img-1",
                videoEndFrameNodeId: "img-2",
                videoReferenceOrder: ["img-1", "img-2"],
            },
        };
        const configNodes = [img1, img2, configNode, video];
        const configConnections: CanvasConnection[] = [
            { id: "c-v", fromNodeId: "vid-1", toNodeId: "cfg-1" },
            { id: "c-1", fromNodeId: "img-1", toNodeId: "cfg-1" },
            { id: "c-2", fromNodeId: "img-2", toNodeId: "cfg-1" },
        ];
        // Deleting Video -> Config edge clears all config-inherited frames on Video.
        const afterUnlinkConfig = cleanupRemovedConnectionsReferenceMetadata(
            configNodes,
            configConnections,
            configConnections.filter((edge) => edge.id !== "c-v"),
            undefined,
            configNodes,
        );
        const unlinkedVideo = afterUnlinkConfig.find((item) => item.id === "vid-1");
        expect(unlinkedVideo?.metadata?.videoStartFrameNodeId).toBeUndefined();
        expect(unlinkedVideo?.metadata?.videoEndFrameNodeId).toBeUndefined();
        expect(unlinkedVideo?.metadata?.videoReferenceOrder).toEqual([]);

        // Deleting the Config node itself also clears stale frame metadata on Video.
        const remainingWithoutConfig = [img1, img2, video];
        const afterDeleteConfig = cleanupRemovedConnectionsReferenceMetadata(
            remainingWithoutConfig,
            configConnections,
            [],
            new Set(["cfg-1"]),
            configNodes,
        );
        const videoAfterConfigDelete = afterDeleteConfig.find((item) => item.id === "vid-1");
        expect(videoAfterConfigDelete?.metadata?.videoStartFrameNodeId).toBeUndefined();
        expect(videoAfterConfigDelete?.metadata?.videoEndFrameNodeId).toBeUndefined();
        expect(videoAfterConfigDelete?.metadata?.videoReferenceOrder).toEqual([]);
    });

    test("stale disconnected frame IDs are ignored in hasConnectedExplicitVideoFrame, resolveVideoReferenceModeState, and canvasVideoOperationPreference", () => {
        expect(hasConnectedExplicitVideoFrame({ videoStartFrameNodeId: "stale-img" }, ["img-1"])).toBe(false);
        expect(hasConnectedExplicitVideoFrame({ videoStartFrameNodeId: "img-1" }, ["img-1"])).toBe(true);

        const state = resolveVideoReferenceModeState({
            metadata: { videoStartFrameNodeId: "stale-img" },
            preferredMode: "all",
            references: makeImageRefs(["img-1", "img-2"]),
            endFrameSupported: true,
            referenceVideoSupported: true,
        });
        expect(state.mode).toBe("all");
        expect(state.startFrameNodeId).toBeUndefined();
        expect(state.endFrameNodeId).toBeUndefined();

        const channel = createModelChannel({ id: "beeftv", name: "BeefTV", baseUrl: "https://beeftv.cn/v1", models: ["wan3.0-video"] });
        channel.modelProfiles = [
            {
                model: "wan3.0-video",
                capability: "video",
                protocol: "beeftv-managed",
                capabilityConfig: { video: managedVideoCatalogItem("wan3.0-video").videoCapabilities },
            },
        ];
        const config = normalizeConfigSnapshot({
            config: { ...defaultConfig, channels: [channel], model: "beeftv::wan3.0-video", videoModel: "beeftv::wan3.0-video" },
        }).config;
        const vidNode: CanvasNodeData = {
            id: "vid-stale",
            type: CanvasNodeType.Video,
            title: "Video",
            position: { x: 0, y: 0 },
            width: 300,
            height: 200,
            metadata: { model: "beeftv::wan3.0-video", videoStartFrameNodeId: "stale-img" },
        };
        const op = canvasVideoOperationPreference(
            config,
            vidNode,
            { textCount: 1, imageCount: 2, videoCount: 0, audioCount: 0, characterCount: 0 },
            "all",
            "beeftv::wan3.0-video",
            ["img-1", "img-2"],
        );
        expect(op).toBe("reference_to_video");
    });

    test("clearing end frame keeps start frame without snapping back, and clearing both frames switches cleanly to reference_to_video when supported", () => {
        const refs = makeImageRefs(["img-1", "img-2"]);
        const channel = createModelChannel({ id: "beeftv", name: "BeefTV", baseUrl: "https://beeftv.cn/v1", models: ["wan3.0-video"] });
        channel.modelProfiles = [
            {
                model: "wan3.0-video",
                capability: "video",
                protocol: "beeftv-managed",
                capabilityConfig: { video: managedVideoCatalogItem("wan3.0-video").videoCapabilities },
            },
        ];
        const config = normalizeConfigSnapshot({
            config: { ...defaultConfig, channels: [channel], model: "beeftv::wan3.0-video", videoModel: "beeftv::wan3.0-video" },
        }).config;

        // 1) Clear end frame while start frame is assigned: start stays img-1, end stays unset (no snap-back).
        const afterClearEnd = buildVideoFrameChangePatch({
            slot: "end",
            nextNodeId: undefined,
            currentStartFrameNodeId: "img-1",
            currentEndFrameNodeId: "img-2",
            canSelectAll: true,
        });
        expect(afterClearEnd).toEqual({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: "img-1",
            videoEndFrameNodeId: undefined,
        });

        const stateAfterClearEnd = resolveVideoReferenceModeState({
            metadata: afterClearEnd,
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: true,
        });
        expect(stateAfterClearEnd.mode).toBe("frames");
        expect(stateAfterClearEnd.startFrameNodeId).toBe("img-1");
        expect(stateAfterClearEnd.endFrameNodeId).toBeUndefined();

        const genMeta = buildVideoGenerationMetadata(
            {
                id: "vid-1",
                type: CanvasNodeType.Video,
                title: "Video",
                position: { x: 0, y: 0 },
                width: 300,
                height: 200,
                metadata: { model: "beeftv::wan3.0-video", ...afterClearEnd },
            },
            {
                referenceImages: [
                    { id: "img-1", name: "1.png", type: "image/png", dataUrl: "/r1" },
                    { id: "img-2", name: "2.png", type: "image/png", dataUrl: "/r2" },
                ],
                referenceVideos: [],
                referenceAudios: [],
            },
            config,
        );
        expect(genMeta.videoStartFrameNodeId).toBe("img-1");
        expect(genMeta.videoEndFrameNodeId).toBeUndefined();

        // 2) Clear remaining start frame on a model supporting reference_to_video -> switches cleanly to "all".
        const afterClearBoth = buildVideoFrameChangePatch({
            slot: "start",
            nextNodeId: undefined,
            currentStartFrameNodeId: "img-1",
            currentEndFrameNodeId: undefined,
            canSelectAll: true,
        });
        expect(afterClearBoth).toEqual({
            videoEditOperation: "reference_to_video",
            videoStartFrameNodeId: undefined,
            videoEndFrameNodeId: undefined,
        });
        const stateAfterClearBoth = resolveVideoReferenceModeState({
            metadata: afterClearBoth,
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: true,
        });
        expect(stateAfterClearBoth.mode).toBe("all");
        expect(stateAfterClearBoth.startFrameNodeId).toBeUndefined();
        expect(stateAfterClearBoth.endFrameNodeId).toBeUndefined();

        // 3) Clearing start while end exists (and vice versa) on frames-only models works cleanly without "" sentinels.
        const framesOnlyClearEnd = buildVideoFrameChangePatch({
            slot: "end",
            nextNodeId: undefined,
            currentStartFrameNodeId: "img-1",
            currentEndFrameNodeId: "img-2",
            canSelectAll: false,
        });
        expect(framesOnlyClearEnd).toEqual({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: "img-1",
            videoEndFrameNodeId: undefined,
        });
        const framesOnlyAfterClearEnd = resolveVideoReferenceModeState({
            metadata: framesOnlyClearEnd,
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: false,
        });
        expect(framesOnlyAfterClearEnd.startFrameNodeId).toBe("img-1");
        expect(framesOnlyAfterClearEnd.endFrameNodeId).toBeUndefined();

        const framesOnlyClearStart = buildVideoFrameChangePatch({
            slot: "start",
            nextNodeId: undefined,
            currentStartFrameNodeId: "img-1",
            currentEndFrameNodeId: "img-2",
            canSelectAll: false,
        });
        expect(framesOnlyClearStart).toEqual({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: undefined,
            videoEndFrameNodeId: "img-2",
        });
        const framesOnlyAfterClearStart = resolveVideoReferenceModeState({
            metadata: framesOnlyClearStart,
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: false,
        });
        expect(framesOnlyAfterClearStart.startFrameNodeId).toBeUndefined();
        expect(framesOnlyAfterClearStart.endFrameNodeId).toBe("img-2");

        // Re-assigning end frame after clearing works cleanly.
        const reassignedEnd = buildVideoFrameChangePatch({
            slot: "end",
            nextNodeId: "img-2",
            currentStartFrameNodeId: "img-1",
            currentEndFrameNodeId: undefined,
            canSelectAll: false,
        });
        expect(reassignedEnd).toEqual({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: "img-1",
            videoEndFrameNodeId: "img-2",
        });

        // 4) Never emits persisted "" sentinel even if invoked with both slots empty on frames-only models.
        const clearedFramesOnly = buildVideoFrameChangePatch({
            slot: "start",
            nextNodeId: undefined,
            currentStartFrameNodeId: "img-1",
            currentEndFrameNodeId: undefined,
            canSelectAll: false,
        });
        expect(clearedFramesOnly).toEqual({
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: undefined,
            videoEndFrameNodeId: undefined,
        });
        for (const patch of [afterClearEnd, afterClearBoth, framesOnlyClearEnd, framesOnlyClearStart, clearedFramesOnly]) {
            expect(patch.videoStartFrameNodeId).not.toBe("");
            expect(patch.videoEndFrameNodeId).not.toBe("");
        }
    });

    test("ConnectedReferenceShelf exposes clear actions appropriately and hides clear on sole remaining frame for frames-only models", () => {
        const refs = makeImageRefs(["img-1", "img-2"]);
        const twoFrameState = resolveVideoReferenceModeState({ references: refs, endFrameSupported: true, referenceVideoSupported: true });
        const twoFrameHtml = renderToStaticMarkup(
            <ConnectedReferenceShelf references={refs} theme={canvasThemes.dark} videoModeState={twoFrameState} onInsert={() => {}} onVideoMetadataChange={() => {}} />,
        );
        expect(twoFrameHtml).toContain('data-reference-frame-clear="first_frame"');
        expect(twoFrameHtml).toContain('data-reference-frame-clear="last_frame"');
        expect(twoFrameHtml).toContain("互换首尾帧");

        const onlyStartOmniState = resolveVideoReferenceModeState({
            metadata: { videoEditOperation: "image_to_video", videoStartFrameNodeId: "img-1", videoEndFrameNodeId: undefined },
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: true,
        });
        const onlyStartOmniHtml = renderToStaticMarkup(
            <ConnectedReferenceShelf references={refs} theme={canvasThemes.dark} videoModeState={onlyStartOmniState} onInsert={() => {}} onVideoMetadataChange={() => {}} />,
        );
        expect(onlyStartOmniHtml).toContain('data-reference-frame-clear="first_frame"');
        expect(onlyStartOmniHtml).toContain("设为尾帧");
        expect(onlyStartOmniHtml).not.toContain("互换首尾帧");

        // Frames-only model (canSelectAll=false): clearing the sole remaining start or end frame is not offered.
        const soleStartFramesOnly = resolveVideoReferenceModeState({
            metadata: { videoEditOperation: "image_to_video", videoStartFrameNodeId: "img-1", videoEndFrameNodeId: undefined },
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: false,
        });
        const soleStartFramesOnlyHtml = renderToStaticMarkup(
            <ConnectedReferenceShelf references={refs} theme={canvasThemes.dark} videoModeState={soleStartFramesOnly} onInsert={() => {}} onVideoMetadataChange={() => {}} />,
        );
        expect(soleStartFramesOnlyHtml).not.toContain("data-reference-frame-clear");
        expect(soleStartFramesOnlyHtml).toContain("设为尾帧");

        const soleEndFramesOnly = resolveVideoReferenceModeState({
            metadata: { videoEditOperation: "image_to_video", videoStartFrameNodeId: undefined, videoEndFrameNodeId: "img-2" },
            references: refs,
            endFrameSupported: true,
            referenceVideoSupported: false,
        });
        const soleEndFramesOnlyHtml = renderToStaticMarkup(
            <ConnectedReferenceShelf references={refs} theme={canvasThemes.dark} videoModeState={soleEndFramesOnly} onInsert={() => {}} onVideoMetadataChange={() => {}} />,
        );
        expect(soleEndFramesOnlyHtml).not.toContain("data-reference-frame-clear");
        expect(soleEndFramesOnlyHtml).toContain("设为首帧");
    });
});
