import { describe, expect, test } from "bun:test";

import { buildNodeGenerationContext, findPendingUpstreamMediaInput, resolveCanvasNodeGenerationPreview } from "../src/components/canvas/canvas-node-generation";
import { cleanupRemovedConnectionsReferenceMetadata } from "../src/lib/canvas/canvas-reference-replace";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "../src/types/canvas";

function node(type: CanvasNodeType, id: string, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id, type, title: id, position: { x: 0, y: 0 }, width: 380, height: 440, metadata };
}

function edge(from: string, to: string): CanvasConnection {
    return { id: `${from}-${to}`, fromNodeId: from, toNodeId: to } as CanvasConnection;
}

describe("上游素材未完成与首尾帧防降级拦截", () => {
    test("直连的上游图片仍在生成：视频节点被拦住，不会悄悄退化成文生视频", () => {
        const image = node(CanvasNodeType.Image, "keyframe", { status: "loading" });
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "image_to_video" });
        const nodes = [image, video];
        const connections = [edge("keyframe", "video")];

        expect(findPendingUpstreamMediaInput("video", nodes, connections)?.id).toBe("keyframe");
        expect(() => buildNodeGenerationContext("video", nodes, connections, "推近镜头", [])).toThrow("仍在生成");
    });

    test("通过配置节点入边链连接的上游图片仍在生成时也会被拦住", () => {
        const image = node(CanvasNodeType.Image, "keyframe", { status: "loading" });
        const cfg = node(CanvasNodeType.Config, "cfg");
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "image_to_video" });
        const nodes = [image, cfg, video];
        const connections = [edge("keyframe", "cfg"), edge("cfg", "video")];

        expect(findPendingUpstreamMediaInput("video", nodes, connections)?.id).toBe("keyframe");
        expect(() => buildNodeGenerationContext("video", nodes, connections, "推近镜头", [])).toThrow("仍在生成");
    });

    test("共享配置拓扑（Video -> Config <- Image）与 Config 节点本身生成时同样拦住仍在生成的上游图片", () => {
        const image = node(CanvasNodeType.Image, "keyframe", { status: "loading" });
        const cfg = node(CanvasNodeType.Config, "cfg");
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "image_to_video" });
        const nodes = [image, cfg, video];
        const connections = [edge("video", "cfg"), edge("keyframe", "cfg")];

        expect(findPendingUpstreamMediaInput("video", nodes, connections)?.id).toBe("keyframe");
        expect(findPendingUpstreamMediaInput("cfg", nodes, connections)?.id).toBe("keyframe");
        expect(() => buildNodeGenerationContext("video", nodes, connections, "推近镜头", [])).toThrow("仍在生成");
        expect(() => buildNodeGenerationContext("cfg", nodes, connections, "推近镜头", [])).toThrow("仍在生成");
    });

    test("经过调色中间节点（Image -> ColorGrade -> Video）且源图仍在生成时同样拦住", () => {
        const image = node(CanvasNodeType.Image, "keyframe", { status: "loading" });
        const grade = node(CanvasNodeType.ColorGrade, "grade");
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "image_to_video" });
        const nodes = [image, grade, video];
        const connections = [edge("keyframe", "grade"), edge("grade", "video")];

        expect(findPendingUpstreamMediaInput("video", nodes, connections)?.id).toBe("keyframe");
        expect(() => buildNodeGenerationContext("video", nodes, connections, "推近镜头", [])).toThrow("仍在生成");
    });

    test("明确处于首尾帧模式或绑定了在连空图节点但上游图片未就绪时，绝不静默降级为文生视频", () => {
        const emptyImage = node(CanvasNodeType.Image, "keyframe", { status: "idle" });
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "image_to_video" });
        const nodes = [emptyImage, video];
        const connections = [edge("keyframe", "video")];

        expect(() => buildNodeGenerationContext("video", nodes, connections, "柔和推近镜头", [])).toThrow("首尾帧模式");
        const preview = resolveCanvasNodeGenerationPreview(video, "video", "柔和推近镜头", nodes, connections, []);
        expect(preview.preflightError).toContain("首尾帧模式");

        // 仅绑定了仍在连接中的首帧节点 ID（尚未设置 videoEditOperation）同样拦截
        const boundVideo = node(CanvasNodeType.Video, "video-bound", { videoStartFrameNodeId: "keyframe" });
        expect(() => buildNodeGenerationContext("video-bound", [emptyImage, boundVideo], [edge("keyframe", "video-bound")], "推近镜头", [])).toThrow("首尾帧模式");
    });

    test("已切换连入角色卡、参考视频或音频时，即使节点残留 image_to_video 也不误拦", () => {
        const character = node(CanvasNodeType.Text, "char-1", {
            workflowKind: "character",
            characterAssetId: "asset-char-1",
            characterCoverUrl: "http://x/char.png",
        });
        const videoWithChar = node(CanvasNodeType.Video, "vid-char", { videoEditOperation: "image_to_video" });
        const charPreview = resolveCanvasNodeGenerationPreview(videoWithChar, "video", "主角走进雨夜书店", [character, videoWithChar], [edge("char-1", "vid-char")], []);
        expect(charPreview.preflightError).toBe("");
        expect(buildNodeGenerationContext("vid-char", [character, videoWithChar], [edge("char-1", "vid-char")], "主角走进雨夜书店", []).characterReferences).toHaveLength(1);

        const refVideo = node(CanvasNodeType.Video, "ref-vid", { content: "http://x/ref.mp4", storageKey: "resource:v1" });
        const videoWithRefVid = node(CanvasNodeType.Video, "vid-ref", { videoEditOperation: "image_to_video" });
        const refVidPreview = resolveCanvasNodeGenerationPreview(videoWithRefVid, "video", "延续动作", [refVideo, videoWithRefVid], [edge("ref-vid", "vid-ref")], []);
        expect(refVidPreview.preflightError).toBe("");
        expect(buildNodeGenerationContext("vid-ref", [refVideo, videoWithRefVid], [edge("ref-vid", "vid-ref")], "延续动作", []).videoCount).toBe(1);

        const audio = node(CanvasNodeType.Audio, "ref-aud", { content: "http://x/a.mp3", storageKey: "resource:a1" });
        const videoWithAudio = node(CanvasNodeType.Video, "vid-aud", { videoEditOperation: "image_to_video" });
        const audPreview = resolveCanvasNodeGenerationPreview(videoWithAudio, "video", "按节拍推进", [audio, videoWithAudio], [edge("ref-aud", "vid-aud")], []);
        expect(audPreview.preflightError).toBe("");
        expect(buildNodeGenerationContext("vid-aud", [audio, videoWithAudio], [edge("ref-aud", "vid-aud")], "按节拍推进", []).audioCount).toBe(1);
    });

    test("历史残留断连的首帧 ID 不误拦，显式非首尾帧模式（text_to_video / reference_to_video）不被残留 ID 覆盖", () => {
        const videoStaleOnly = node(CanvasNodeType.Video, "vid-stale", { videoStartFrameNodeId: "deleted-img" });
        expect(resolveCanvasNodeGenerationPreview(videoStaleOnly, "video", "雨夜街道", [videoStaleOnly], [], []).preflightError).toBe("");
        expect(buildNodeGenerationContext("vid-stale", [videoStaleOnly], [], "雨夜街道", []).imageCount).toBe(0);

        const emptyImage = node(CanvasNodeType.Image, "keyframe", { status: "idle" });
        const videoExplicitText = node(CanvasNodeType.Video, "vid-t2v", {
            videoEditOperation: "text_to_video",
            videoStartFrameNodeId: "keyframe",
        });
        expect(resolveCanvasNodeGenerationPreview(videoExplicitText, "video", "雨夜街道", [emptyImage, videoExplicitText], [edge("keyframe", "vid-t2v")], []).preflightError).toBe("");
    });

    test("断开最后一条上游图片连线（含直连与 Video -> Config）自动清理 image_to_video，避免视频节点被永久锁死", () => {
        const img1 = node(CanvasNodeType.Image, "img-1", { content: "http://x/1.png", storageKey: "resource:1" });
        const img2 = node(CanvasNodeType.Image, "img-2", { content: "http://x/2.png", storageKey: "resource:2" });
        const video = node(CanvasNodeType.Video, "vid-1", {
            videoEditOperation: "image_to_video",
            videoStartFrameNodeId: "img-1",
            videoEndFrameNodeId: "img-2",
        });
        const twoEdges = [edge("img-1", "vid-1"), edge("img-2", "vid-1")];

        // 仅断开 img-2 时仍有 img-1 在连：保留 image_to_video
        const afterPartialDisconnect = cleanupRemovedConnectionsReferenceMetadata([img1, img2, video], twoEdges, [twoEdges[0]]);
        const videoPartial = afterPartialDisconnect.find((n) => n.id === "vid-1")!;
        expect(videoPartial.metadata?.videoEditOperation).toBe("image_to_video");

        // 断开最后一条图片连线：清理 image_to_video，节点恢复可做文生视频
        const afterFullDisconnect = cleanupRemovedConnectionsReferenceMetadata([img1, videoPartial], [twoEdges[0]], []);
        const videoUnlinked = afterFullDisconnect.find((n) => n.id === "vid-1")!;
        expect(videoUnlinked.metadata?.videoEditOperation).toBeUndefined();
        expect(resolveCanvasNodeGenerationPreview(videoUnlinked, "video", "纯文生视频测试", [videoUnlinked], [], []).preflightError).toBe("");

        // Config 拓扑断开 Video -> Config 同样清理 image_to_video
        const cfg = node(CanvasNodeType.Config, "cfg-1");
        const cfgVideo = node(CanvasNodeType.Video, "vid-cfg", { videoEditOperation: "image_to_video", videoStartFrameNodeId: "img-1" });
        const cfgEdges = [edge("vid-cfg", "cfg-1"), edge("img-1", "cfg-1")];
        const afterUnlinkCfg = cleanupRemovedConnectionsReferenceMetadata([img1, cfg, cfgVideo], cfgEdges, [cfgEdges[1]]);
        expect(afterUnlinkCfg.find((n) => n.id === "vid-cfg")?.metadata?.videoEditOperation).toBeUndefined();
    });

    test("上游完成后不再拦截", () => {
        const image = node(CanvasNodeType.Image, "keyframe", { status: "success", content: "http://x/a.png", storageKey: "resource:a" });
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "image_to_video" });
        expect(findPendingUpstreamMediaInput("video", [image, video], [edge("keyframe", "video")])).toBeNull();
        const ctx = buildNodeGenerationContext("video", [image, video], [edge("keyframe", "video")], "推近镜头", []);
        expect(ctx.imageCount).toBe(1);
    });

    test("文生视频节点（无首尾帧模式）不误拦", () => {
        const video = node(CanvasNodeType.Video, "video", { videoEditOperation: "text_to_video" });
        const ctx = buildNodeGenerationContext("video", [video], [], "雨夜旧书店外景", []);
        expect(ctx.imageCount).toBe(0);
    });

    test("图片节点作为目标时同样拦住仍在生成的参考图", () => {
        const ref = node(CanvasNodeType.Image, "ref", { status: "loading" });
        const target = node(CanvasNodeType.Image, "target");
        expect(findPendingUpstreamMediaInput("target", [ref, target], [edge("ref", "target")])?.id).toBe("ref");
    });

    test("文本等非素材上游不参与拦截", () => {
        const text = node(CanvasNodeType.Text, "text", { status: "loading" });
        const video = node(CanvasNodeType.Video, "video");
        expect(findPendingUpstreamMediaInput("video", [text, video], [edge("text", "video")])).toBeNull();
    });
});
