import { expect, test } from "bun:test";
import { resolveCanvasNodeGenerationPreview, hydrateNodeGenerationContext, buildNodeGenerationContext } from "../src/components/canvas/canvas-node-generation";
import { migrateCanvasNodeReferenceMetadata } from "../src/lib/canvas/canvas-reference-replace";
import { resolveVideoReferenceModeState } from "../src/lib/canvas/video-reference-mode";
import { CanvasNodeType } from "../src/types/canvas";

const extractedCalls: Array<{ projectId: string; videoId: string; clientOperationId: string }> = [];
const mockExtractReferenceAudio = async (input: {
    videoRef: { id?: string; name?: string; url?: string; storageKey?: string; durationMs?: number };
    projectId: string;
    clientOperationId: string;
}) => {
    extractedCalls.push({
        projectId: input.projectId,
        videoId: input.videoRef.id || "",
        clientOperationId: input.clientOperationId,
    });
    return {
        id: input.videoRef.id || "v-ref",
        name: `${input.videoRef.name || "视频"} · 音轨`,
        type: "audio/mpeg",
        url: "https://example.test/extracted-audio.mp3",
        storageKey: "resource:audio-extracted-1",
        durationMs: input.videoRef.durationMs ?? 5000,
    };
};

test("connected video marked in videoAudioOnlyNodeIds routes to referenceAudios without video face reference", async () => {
    extractedCalls.length = 0;
    const refVideo = {
        id: "vid-src",
        type: CanvasNodeType.Video,
        title: "人声素材",
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: {
            content: "https://example.test/ref.mp4",
            storageKey: "resource:vid-src-1",
            durationMs: 5000,
        },
    };
    const targetVideo = {
        id: "vid-target",
        type: CanvasNodeType.Video,
        title: "目标镜头",
        position: { x: 400, y: 0 },
        width: 320,
        height: 180,
        metadata: {
            prompt: "参考 @[node:vid-src] 的人声语调",
            videoAudioOnlyNodeIds: ["vid-src"],
        },
    };
    const connections = [{ id: "edge-1", fromNodeId: "vid-src", toNodeId: "vid-target" }];
    const nodes = [refVideo, targetVideo];

    const modeWithAudioOnly = resolveVideoReferenceModeState({
        metadata: targetVideo.metadata,
        references: [
            { nodeId: "img-1", kind: "image", label: "图片1", active: true },
            { nodeId: "vid-src", kind: "video", label: "视频1", active: true },
        ],
        referenceVideoSupported: true,
        maxFrameAudios: 1,
    });
    expect(modeWithAudioOnly.canSelectFrames).toBe(true);
    const modeWithFullVideo = resolveVideoReferenceModeState({
        metadata: { prompt: targetVideo.metadata.prompt },
        references: [
            { nodeId: "img-1", kind: "image", label: "图片1", active: true },
            { nodeId: "vid-src", kind: "video", label: "视频1", active: true },
        ],
        referenceVideoSupported: true,
        maxFrameAudios: 1,
    });
    expect(modeWithFullVideo.canSelectFrames).toBe(false);

    const preview = resolveCanvasNodeGenerationPreview(targetVideo, "video", targetVideo.metadata.prompt, nodes, connections, []);
    expect(preview.referenceVideos).toHaveLength(0);
    expect(preview.referenceAudios).toHaveLength(1);
    expect(preview.referenceAudios[0].extractFromVideo?.id).toBe("vid-src");
    expect(preview.inputSummary.videoCount).toBe(0);
    expect(preview.inputSummary.audioCount).toBe(1);

    const hydrated = await hydrateNodeGenerationContext(
        {
            prompt: targetVideo.metadata.prompt,
            referenceImages: [],
            referenceVideos: preview.referenceVideos,
            referenceAudios: preview.referenceAudios,
            characterReferences: [],
            resolvedCharacterVersions: [],
            resolvedCharacterVoices: [],
            textCount: 0,
            imageCount: 0,
            videoCount: 0,
            audioCount: 1,
        },
        "proj-1",
        undefined,
        "video",
        false,
        true,
        undefined,
        undefined,
        mockExtractReferenceAudio,
    );
    expect(extractedCalls).toHaveLength(1);
    expect(extractedCalls[0].projectId).toBe("proj-1");
    expect(extractedCalls[0].videoId).toBe("vid-src");
    expect(hydrated.referenceVideos).toHaveLength(0);
    expect(hydrated.referenceAudios).toHaveLength(1);
    expect(hydrated.referenceAudios[0].sourceNodeId).toBe("vid-src");
    expect(hydrated.referenceAudios[0].url).toBe("https://example.test/extracted-audio.mp3");
    expect(hydrated.referenceAudios[0].storageKey).toBe("resource:audio-extracted-1");
});

test("audio-only video preserves @视频N canvas slots in 2-video graphs without misbinding to the other video", () => {
    const vid1 = {
        id: "vid-voice",
        type: CanvasNodeType.Video,
        title: "人声视频",
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: { content: "https://example.test/v1.mp4", storageKey: "resource:v1", durationMs: 4000 },
    };
    const vid2 = {
        id: "vid-motion",
        type: CanvasNodeType.Video,
        title: "动作视频",
        position: { x: 0, y: 240 },
        width: 320,
        height: 180,
        metadata: { content: "https://example.test/v2.mp4", storageKey: "resource:v2", durationMs: 4000 },
    };
    const target = {
        id: "vid-target",
        type: CanvasNodeType.Video,
        title: "输出镜头",
        position: { x: 400, y: 0 },
        width: 320,
        height: 180,
        metadata: {
            prompt: "只参考 @视频1 的声音节奏，画面动作跟随 @视频2",
            videoAudioOnlyNodeIds: ["vid-voice"],
        },
    };
    const connections = [
        { id: "e1", fromNodeId: "vid-voice", toNodeId: "vid-target" },
        { id: "e2", fromNodeId: "vid-motion", toNodeId: "vid-target" },
    ];
    const compiled = buildNodeGenerationContext(target.id, [vid1, vid2, target], connections, target.metadata.prompt, [], true, { preserveMediaBindings: true });
    expect(compiled.referenceAudios).toHaveLength(1);
    expect(compiled.referenceAudios[0].sourceNodeId).toBe("vid-voice");
    expect(compiled.referenceVideos).toHaveLength(1);
    expect(compiled.referenceVideos[0].id).toBe("vid-motion");
    expect(compiled.prompt).toContain("@音频1");
    expect(compiled.prompt).toContain("@视频1");

    // Single-video @视频1 mention must also resolve cleanly to referenceAudios without leaking face frames.
    const singleTarget = {
        ...target,
        metadata: { prompt: "参考 @视频1 的旁白语气", videoAudioOnlyNodeIds: ["vid-voice"] },
    };
    const singleCompiled = buildNodeGenerationContext(
        singleTarget.id,
        [vid1, singleTarget],
        [{ id: "e1", fromNodeId: "vid-voice", toNodeId: "vid-target" }],
        singleTarget.metadata.prompt,
        [],
        true,
        { preserveMediaBindings: true },
    );
    expect(singleCompiled.referenceAudios).toHaveLength(1);
    expect(singleCompiled.referenceAudios[0].sourceNodeId).toBe("vid-voice");
    expect(singleCompiled.referenceVideos).toHaveLength(0);
    expect(singleCompiled.prompt).toContain("@音频1");
});

test("migrateCanvasNodeReferenceMetadata remaps or drops videoAudioOnlyNodeIds on reference replacement or removal", () => {
    const baseMeta = {
        videoAudioOnlyNodeIds: ["vid-1", "vid-2"],
        videoReferenceOrder: ["vid-1", "vid-2"],
    };
    const remapped = migrateCanvasNodeReferenceMetadata(
        baseMeta,
        "vid-1",
        { nextNodeId: "vid-3", isImage: false, isVideo: true, isMediaOrCharacter: true },
        true,
    );
    expect(remapped?.videoAudioOnlyNodeIds).toEqual(["vid-3", "vid-2"]);

    const replacedWithImage = migrateCanvasNodeReferenceMetadata(
        baseMeta,
        "vid-1",
        { nextNodeId: "img-9", isImage: true, isVideo: false, isMediaOrCharacter: true },
        true,
    );
    expect(replacedWithImage?.videoAudioOnlyNodeIds).toEqual(["vid-2"]);

    const removedLast = migrateCanvasNodeReferenceMetadata(
        { videoAudioOnlyNodeIds: ["vid-1"] },
        "vid-1",
        null,
        true,
    );
    expect(removedLast?.videoAudioOnlyNodeIds).toBeUndefined();
});
