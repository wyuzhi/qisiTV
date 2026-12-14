import { describe, expect, test } from "bun:test";

import {
    encodeCanvasNodeDragPayload,
    insertCanvasNodeTokensInDraft,
    parseCanvasNodeDragPayload,
} from "@/lib/canvas/canvas-node-dnd";
import { buildCanvasNodeOutlineGroups } from "@/lib/canvas/canvas-node-outline";
import {
    filterAssistantSlashSkills,
    findAssistantSlashSkillTrigger,
    stripAssistantSlashTrigger,
} from "@/pages/canvas/canvas-assistant-slash-skill";
import {
    buildCandidatePickPrompt,
    resolveTurnComparisonGroup,
} from "@/pages/canvas/canvas-assistant-version-compare";
import type { AssistantTurn } from "@/services/api/agent-assistant";
import type { Skill } from "@/services/api/skills";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeNode(overrides: Partial<CanvasNodeData> & { id: string; type: CanvasNodeType }): CanvasNodeData {
    return {
        title: overrides.id,
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: {},
        ...overrides,
    };
}

function makeTurn(overrides: Partial<AssistantTurn> = {}): AssistantTurn {
    return {
        turnId: "turn-1",
        userText: "生成对比",
        selectedNodeIds: [],
        reply: "已生成两版方案",
        toolCalls: [],
        reasoning: [],
        change: null,
        proposals: [],
        scriptProposals: [],
        outputs: [],
        plan: null,
        error: null,
        cancelled: false,
        supplements: [],
        attachments: [],
        skills: [],
        createdAt: "2026-12-03T00:00:00Z",
        ...overrides,
    };
}

describe("canvas node outline tree", () => {
    const nodes: CanvasNodeData[] = [
        makeNode({ id: "frame-1", type: CanvasNodeType.Frame, title: "第一幕", position: { x: 0, y: 0 } }),
        makeNode({ id: "img-root", type: CanvasNodeType.Image, title: "镜头1首帧", parentId: "frame-1", position: { x: 20, y: 40 }, metadata: { isBatchRoot: true, shotIndex: 1 } }),
        makeNode({ id: "img-child", type: CanvasNodeType.Image, title: "镜头1变体", parentId: "frame-1", position: { x: 40, y: 40 }, metadata: { batchRootId: "img-root" } }),
        makeNode({ id: "vid-1", type: CanvasNodeType.Video, title: "雨夜冲刺", position: { x: 400, y: 0 }, metadata: { vquality: "480p" } }),
    ];

    test("groups frame children under frames and folds batch children", () => {
        const groups = buildCanvasNodeOutlineGroups(nodes, { mode: "group" });
        expect(groups.map((g) => g.label)).toEqual(["第一幕", "画布散落节点"]);
        expect(groups[0]!.items).toHaveLength(1);
        expect(groups[0]!.items[0]!.node.id).toBe("img-root");
        expect(groups[0]!.items[0]!.batchChildren.map((c) => c.id)).toEqual(["img-child"]);
        expect(groups[1]!.items.map((i) => i.node.id)).toEqual(["vid-1"]);
    });

    test("groups by media type and filters by keyword", () => {
        const typeGroups = buildCanvasNodeOutlineGroups(nodes, { mode: "type" });
        expect(typeGroups.map((g) => g.label)).toEqual(["视频", "图片", "画框与分组"]);

        const filtered = buildCanvasNodeOutlineGroups(nodes, { mode: "group", query: "480p" });
        expect(filtered).toHaveLength(1);
        expect(filtered[0]!.items.map((i) => i.node.id)).toEqual(["vid-1"]);
    });
});

describe("canvas node drag-and-drop payload and token insertion", () => {
    test("round-trips deduplicated node IDs", () => {
        const raw = encodeCanvasNodeDragPayload(["n1", "n2", "n1", "  "]);
        expect(parseCanvasNodeDragPayload(raw)).toEqual(["n1", "n2"]);
        expect(parseCanvasNodeDragPayload("not-json")).toEqual([]);
    });

    test("inserts node mention tokens cleanly without duplicating existing ones", () => {
        const first = insertCanvasNodeTokensInDraft("对比这版", ["n1", "n2"]);
        expect(first.nextValue).toBe("对比这版 @[node:n1] @[node:n2] ");
        expect(first.insertedCount).toBe(2);

        const second = insertCanvasNodeTokensInDraft(first.nextValue, ["n1", "n3"]);
        expect(second.nextValue).toBe("对比这版 @[node:n1] @[node:n2] @[node:n3] ");
        expect(second.insertedCount).toBe(1);
    });
});

describe("assistant slash skill trigger", () => {
    const skills: Skill[] = [
        { skillId: "drama-precheck", skillName: "微短剧过审预检", description: "红果上线前合规体检", versionId: "v1", contentHash: "a".repeat(64), version: "1.0.0", status: 1, isAdded: true },
        { skillId: "viral-clone", skillName: "爆款视频复刻", description: "拆解钩子复刻节奏", versionId: "v2", contentHash: "b".repeat(64), version: "1.0.0", status: 1, isAdded: true },
    ] as Skill[];

    test("fires only at start or after whitespace and ignores URLs and paths", () => {
        expect(findAssistantSlashSkillTrigger("/", 1)).toEqual({ start: 0, end: 1, query: "" });
        expect(findAssistantSlashSkillTrigger("帮我检查 /预检", 8)).toEqual({ start: 5, end: 8, query: "预检" });
        expect(findAssistantSlashSkillTrigger("https://example.com/a", 21)).toBeNull();
        expect(findAssistantSlashSkillTrigger("dir/file", 8)).toBeNull();
    });

    test("filters skills and strips slash trigger cleanly", () => {
        expect(filterAssistantSlashSkills(skills, "红果").map((s) => s.skillId)).toEqual(["drama-precheck"]);
        const stripped = stripAssistantSlashTrigger("帮我检查 /预检 这条片子", { start: 5, end: 8 });
        expect(stripped.nextValue).toBe("帮我检查 这条片子");
        expect(stripped.cursor).toBe(5);
    });
});

describe("assistant 480p sample and multi-version comparison group", () => {
    test("surfaces single 480p video sample with upscale prompt", () => {
        const sampleNode = makeNode({
            id: "vid-480",
            type: CanvasNodeType.Video,
            title: "镜头1试样",
            metadata: { status: "success", content: "/api/resources/r1/file", storageKey: "resource:r1", vquality: "480p", durationMs: 5000 },
        });
        const turn = makeTurn({
            change: { createdNodeIds: ["vid-480"], updatedNodeIds: [], deletedNodeIds: [], connectionDelta: 0 },
        });
        const group = resolveTurnComparisonGroup(turn, [sampleNode]);
        expect(group?.mode).toBe("sample");
        expect(group?.candidates).toHaveLength(1);
        expect(group?.candidates[0]!.isLowResSample).toBe(true);
        expect(group?.candidates[0]!.videoUrl).toBe("/api/resources/r1/file");
        expect(group?.candidates[0]!.videoStorageKey).toBe("resource:r1");
        expect(buildCandidatePickPrompt(group!.candidates[0]!, "upscale")).toContain("@[node:vid-480]");
        expect(buildCandidatePickPrompt(group!.candidates[0]!, "upscale")).toContain("高清正式版");

        const libtvSample = makeNode({
            id: "vid-libtv",
            type: CanvasNodeType.Video,
            title: "LibTV 试样",
            metadata: {
                status: "success",
                content: "https://libtv-res.liblib.art/clip.mp4?x-oss-process=video/snapshot,t_1000,f_jpg",
                importSource: { provider: "libtv", projectId: "p1", nodeId: "n1" },
                vquality: "480p",
            },
        });
        const libtvGroup = resolveTurnComparisonGroup(
            makeTurn({ change: { createdNodeIds: ["vid-libtv"], updatedNodeIds: [], deletedNodeIds: [], connectionDelta: 0 } }),
            [libtvSample],
        );
        expect(libtvGroup?.candidates[0]!.videoUrl).toBe("https://libtv-res.liblib.art/clip.mp4");
    });

    test("surfaces multi-version side-by-side comparison including sibling versions", () => {
        const v1 = makeNode({
            id: "img-a",
            type: CanvasNodeType.Image,
            title: "主角定妆 A",
            metadata: { status: "success", content: "/api/resources/a", versionLabel: "A", versionPrimary: true },
        });
        const v2 = makeNode({
            id: "img-b",
            type: CanvasNodeType.Image,
            title: "主角定妆 B",
            metadata: { status: "success", content: "/api/resources/b", versionOfNodeId: "img-a", versionLabel: "B" },
        });
        const turn = makeTurn({
            change: { createdNodeIds: ["img-b"], updatedNodeIds: [], deletedNodeIds: [], connectionDelta: 0 },
        });
        const group = resolveTurnComparisonGroup(turn, [v1, v2]);
        expect(group?.mode).toBe("multi-version");
        expect(group?.candidates.map((c) => c.node.id)).toEqual(["img-b", "img-a"]);
        expect(buildCandidatePickPrompt(group!.candidates[0]!, "proceed")).toContain("@[node:img-b]");
    });

    test("does not show compare card for a single non-sample HD output or unrelated multi-shot nodes", () => {
        const hd1 = makeNode({
            id: "vid-hd-1",
            type: CanvasNodeType.Video,
            title: "镜头1成片",
            metadata: { status: "success", content: "/api/resources/hd1", vquality: "1080p" },
        });
        const hd2 = makeNode({
            id: "vid-hd-2",
            type: CanvasNodeType.Video,
            title: "镜头2成片",
            metadata: { status: "success", content: "/api/resources/hd2", vquality: "1080p" },
        });
        const singleTurn = makeTurn({
            change: { createdNodeIds: ["vid-hd-1"], updatedNodeIds: [], deletedNodeIds: [], connectionDelta: 0 },
        });
        expect(resolveTurnComparisonGroup(singleTurn, [hd1])).toBeNull();

        const multiShotTurn = makeTurn({
            change: { createdNodeIds: ["vid-hd-1", "vid-hd-2"], updatedNodeIds: [], deletedNodeIds: [], connectionDelta: 0 },
        });
        expect(resolveTurnComparisonGroup(multiShotTurn, [hd1, hd2])).toBeNull();
    });

    test("pulls in sibling variants when touching version root and excludes proxy batch root", () => {
        const root = makeNode({
            id: "img-root",
            type: CanvasNodeType.Image,
            title: "定妆主版",
            metadata: { status: "success", content: "/api/resources/r", versionPrimary: true, versionLabel: "A" },
        });
        const child = makeNode({
            id: "img-v2",
            type: CanvasNodeType.Image,
            title: "定妆备选",
            metadata: { status: "success", content: "/api/resources/v2", versionOfNodeId: "img-root", versionLabel: "B" },
        });
        const rootTurn = makeTurn({
            change: { createdNodeIds: [], updatedNodeIds: ["img-root"], deletedNodeIds: [], connectionDelta: 0 },
        });
        const rootGroup = resolveTurnComparisonGroup(rootTurn, [root, child]);
        expect(rootGroup?.mode).toBe("multi-version");
        expect(rootGroup?.candidates.map((c) => c.node.id)).toEqual(["img-root", "img-v2"]);

        const batchProxy = makeNode({
            id: "batch-root",
            type: CanvasNodeType.Image,
            title: "批图容器",
            metadata: { status: "success", content: "/api/resources/b1", isBatchRoot: true, primaryImageId: "batch-1" },
        });
        const batch1 = makeNode({
            id: "batch-1",
            type: CanvasNodeType.Image,
            title: "方案1",
            metadata: { status: "success", content: "/api/resources/b1", batchRootId: "batch-root" },
        });
        const batch2 = makeNode({
            id: "batch-2",
            type: CanvasNodeType.Image,
            title: "方案2",
            metadata: { status: "success", content: "/api/resources/b2", batchRootId: "batch-root" },
        });
        const regenerating = makeNode({
            id: "batch-3",
            type: CanvasNodeType.Image,
            title: "重绘中",
            metadata: { status: "success", content: "/api/resources/old", batchRootId: "batch-root", taskOutcome: { phase: "running", regenerate: "blocked" } },
        });
        const batchTurn = makeTurn({
            change: { createdNodeIds: ["batch-root", "batch-1", "batch-2", "batch-3"], updatedNodeIds: [], deletedNodeIds: [], connectionDelta: 0 },
        });
        const batchGroup = resolveTurnComparisonGroup(batchTurn, [batchProxy, batch1, batch2, regenerating]);
        expect(batchGroup?.mode).toBe("multi-version");
        expect(batchGroup?.candidates.map((c) => c.node.id)).toEqual(["batch-1", "batch-2"]);
        expect(batchGroup?.candidates[0]!.isPrimary).toBe(true);
    });
});
