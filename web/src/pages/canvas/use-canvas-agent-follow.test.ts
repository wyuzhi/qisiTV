import assert from "node:assert/strict";
import test from "node:test";

import { resolveRenderedCanvasConnections } from "@/lib/canvas/canvas-connection-policy";
import { interpolateViewportFlyTo } from "@/lib/canvas/canvas-viewport";
import {
    notifyCanvasAgentActivity,
    subscribeCanvasAgentActivity,
    type CanvasAgentActivity,
} from "@/services/canvas-external-writes";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import {
    buildAgentCameraBeats,
    createAgentBeatSpotlight,
    extractAgentPromptPreview,
    resolveAgentSpotlightRenderState,
} from "./canvas-agent-choreography";
import { assistantOrderTargetLines } from "./canvas-assistant-copy";
import { applyAgentSpotlightDimming, highlightAssistantNodes } from "./canvas-assistant-highlight";
import { activityBadgeLabel, formatAgentActivityText } from "./use-canvas-agent-follow";

test("routes live agent activity strictly by canvasId without leaking across canvases", () => {
    const receivedA: CanvasAgentActivity[] = [];
    const receivedB: CanvasAgentActivity[] = [];
    const unsubA = subscribeCanvasAgentActivity("c-a", (act) => receivedA.push(act));
    const unsubB = subscribeCanvasAgentActivity("c-b", (act) => receivedB.push(act));

    notifyCanvasAgentActivity("c-a", {
        id: "act-1",
        canvasId: "c-a",
        op: "canvas.node.update",
        phase: "write",
        callerKind: "assistant",
        clientLabel: "创作助手",
        revision: 4,
        summary: "修改 镜1首帧",
        focusNodeIds: ["n1"],
        updatedNodeIds: ["n1"],
    });

    assert.equal(receivedA.length, 1);
    assert.equal(receivedA[0]?.summary, "修改 镜1首帧");
    assert.equal(receivedB.length, 0);

    unsubA();
    unsubB();
});

test("derives concise node badge labels and readable HUD copy for inspect, create, edit, and propose", () => {
    assert.equal(activityBadgeLabel({ phase: "inspect" }), "助手查看中");
    assert.equal(activityBadgeLabel({ phase: "propose" }), "准备生成");
    assert.equal(activityBadgeLabel({ phase: "write", createdNodeIds: ["n1"] }), "助手新建");
    assert.equal(activityBadgeLabel({ phase: "write", createdNodeIds: [] }), "助手编辑中");

    const nodes = [
        { id: "n1", title: "镜1首帧" },
        { id: "n2", title: "镜2视频" },
    ];
    assert.equal(
        formatAgentActivityText(
            { clientLabel: "创作助手", summary: "查看节点详情", phase: "inspect", focusNodeIds: ["n1"] },
            nodes,
        ),
        "创作助手 · 查看「镜1首帧」",
    );
    assert.equal(
        formatAgentActivityText(
            { clientLabel: "创作助手", summary: "查看节点详情", phase: "inspect", focusNodeIds: ["n1", "n2"] },
            nodes,
        ),
        "创作助手 · 查看 镜1首帧 等 2 个节点",
    );
    assert.equal(
        formatAgentActivityText(
            { clientLabel: "Codex", summary: "新增 镜3首帧", phase: "write", focusNodeIds: ["n3"] },
            nodes,
        ),
        "Codex · 新增 镜3首帧",
    );
});

function createFakeElement() {
    const classes = new Set<string>();
    return {
        dataset: {} as Record<string, string | undefined>,
        classList: {
            add: (...names: string[]) => names.forEach((n) => classes.add(n)),
            remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
            contains: (name: string) => classes.has(name),
        },
    };
}

test("highlightAssistantNodes preserves active live spotlight and cancels stale retry timers", () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevCss = (globalThis as Record<string, unknown>).CSS;
    let nextId = 1;
    const timers = new Map<number, { fn: () => void; delay: number }>();
    (globalThis as Record<string, unknown>).CSS = { escape: (v: string) => v };
    (globalThis as Record<string, unknown>).window = {
        setTimeout: (fn: () => void, delay = 0) => {
            const id = nextId++;
            timers.set(id, { fn, delay });
            return id;
        },
        clearTimeout: (id: number) => {
            timers.delete(id);
        },
    };

    try {
        const nodes = new Map<string, ReturnType<typeof createFakeElement>>();
        const container = {
            querySelector: (selector: string) => {
                const match = /data-node-id="([^"]+)"/.exec(selector);
                return match ? (nodes.get(match[1]) ?? null) : null;
            },
        } as unknown as HTMLElement;

        const runDelays = (maxDelay: number) => {
            for (const [id, entry] of [...timers.entries()]) {
                if (entry.delay <= maxDelay) {
                    timers.delete(id);
                    entry.fn();
                }
            }
        };

        // 1. 实时高亮已上屏后，兜底的 preserveLive 刷新回调不能降级它的脉冲与标签。
        const el1 = createFakeElement();
        nodes.set("n-live", el1);
        highlightAssistantNodes(container, ["n-live"], { label: "助手新建", live: true, durationMs: 3800 });
        runDelays(0);
        assert.equal(el1.dataset.assistantBadge, "助手新建");
        assert.equal(el1.classList.contains("canvas-assistant-live"), true);

        highlightAssistantNodes(container, ["n-live"], { preserveLive: true });
        runDelays(0);
        assert.equal(el1.dataset.assistantBadge, "助手新建");
        assert.equal(el1.classList.contains("canvas-assistant-live"), true);

        // 2. 节点尚未挂上时收到 live 高亮，随后 preserveLive 不应抢占；等节点挂载后重试命中 live。
        highlightAssistantNodes(container, ["n-pending"], { label: "助手编辑中", live: true, durationMs: 3800 });
        runDelays(0);
        highlightAssistantNodes(container, ["n-pending"], { preserveLive: true });
        const el2 = createFakeElement();
        nodes.set("n-pending", el2);
        runDelays(180);
        assert.equal(el2.dataset.assistantBadge, "助手编辑中");
        assert.equal(el2.classList.contains("canvas-assistant-live"), true);

        // 3. 较早的普通调用重试被后续 live 调用取消，不会在 180ms/520ms 覆盖新标签。
        highlightAssistantNodes(container, ["n-race"], { label: "助手", live: false });
        runDelays(0);
        const el3 = createFakeElement();
        nodes.set("n-race", el3);
        highlightAssistantNodes(container, ["n-race"], { label: "准备生成", live: true, durationMs: 3800 });
        runDelays(520);
        assert.equal(el3.dataset.assistantBadge, "准备生成");
        assert.equal(el3.classList.contains("canvas-assistant-live"), true);
    } finally {
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else (globalThis as Record<string, unknown>).window = prevWindow;
        if (prevCss === undefined) delete (globalThis as Record<string, unknown>).CSS;
        else (globalThis as Record<string, unknown>).CSS = prevCss;
    }
});

test("proposal summary renders H3 video controls and extra flags cleanly", () => {
    const lines = assistantOrderTargetLines({
        proposalId: "p-1",
        kind: "video",
        model: "h3-max",
        modelKey: "beeftv::h3-max",
        nodeIds: ["v1"],
        targets: [
            {
                nodeId: "v1",
                title: "镜1视频",
                kind: "video",
                model: "h3-max",
                modelKey: "beeftv::h3-max",
                prompt: "镜头缓缓推进",
                referenceNodeIds: [],
                parameters: {
                    promptExpansionMode: "quality",
                    damageLevel: "light",
                    seed: "123456789",
                    videoMiddleFrameTime: "2.5",
                    returnLastFrame: "true",
                    videoWebSearch: "false",
                },
            },
        ],
    });
    const line = lines[0] || "";
    assert.match(line, /提示词增强：高质量/);
    assert.match(line, /磨损程度：轻度/);
    assert.match(line, /随机种子：123456789/);
    assert.match(line, /中间帧时间：2\.5s/);
    assert.match(line, /返回尾帧：开启/);
    assert.match(line, /联网搜索：关闭/);
});

function makeNode(id: string, type: CanvasNodeType, title: string, x: number, y: number): CanvasNodeData {
    return {
        id,
        type,
        title,
        position: { x, y },
        width: type === CanvasNodeType.Audio ? 340 : 720,
        height: type === CanvasNodeType.Audio ? 120 : 405,
        metadata: {},
    };
}

test("buildAgentCameraBeats choreographs script -> anchor -> shot pairs -> overview with edge spotlights", () => {
    const nodes: CanvasNodeData[] = [
        makeNode("script-1", CanvasNodeType.Script, "热点脚本", 0, 100),
        makeNode("anchor-char", CanvasNodeType.Image, "黄仁勋角色三视图", 1000, 100),
        makeNode("img-1", CanvasNodeType.Image, "镜 1 首帧", 1900, 100),
        makeNode("vid-1", CanvasNodeType.Video, "镜 1 视频", 2800, 100),
        makeNode("img-2", CanvasNodeType.Image, "镜 2 首帧", 1900, 620),
        makeNode("vid-2", CanvasNodeType.Video, "镜 2 视频", 2800, 620),
        makeNode("img-3", CanvasNodeType.Image, "镜 3 首帧", 1900, 1140),
        makeNode("vid-3", CanvasNodeType.Video, "镜 3 视频", 2800, 1140),
        makeNode("img-4", CanvasNodeType.Image, "镜 4 首帧", 1900, 1660),
        makeNode("vid-4", CanvasNodeType.Video, "镜 4 视频", 2800, 1660),
        makeNode("img-5", CanvasNodeType.Image, "镜 5 首帧", 1900, 2180),
        makeNode("vid-5", CanvasNodeType.Video, "镜 5 视频", 2800, 2180),
    ];
    const connections: CanvasConnection[] = [
        { id: "e-a1", fromNodeId: "anchor-char", toNodeId: "img-1" },
        { id: "e-a2", fromNodeId: "anchor-char", toNodeId: "img-2" },
        { id: "e-1", fromNodeId: "img-1", toNodeId: "vid-1" },
        { id: "e-2", fromNodeId: "img-2", toNodeId: "vid-2" },
        { id: "e-3", fromNodeId: "img-3", toNodeId: "vid-3" },
        { id: "e-4", fromNodeId: "img-4", toNodeId: "vid-4" },
        { id: "e-5", fromNodeId: "img-5", toNodeId: "vid-5" },
    ];
    const allIds = nodes.map((n) => n.id);
    const beats = buildAgentCameraBeats(
        {
            id: "act-create",
            canvasId: "c1",
            op: "canvas.script.prepare",
            phase: "write",
            callerKind: "assistant",
            clientLabel: "创作助手",
            summary: "新增分镜与首帧节点",
            createdNodeIds: allIds,
            focusNodeIds: allIds,
        },
        nodes,
        connections,
    );

    // 7 stations capped to 5 close-up beats + 1 final establishing overview = 6 beats.
    assert.equal(beats.length, 6);
    assert.deepEqual(beats[0]?.nodeIds, ["script-1"]);
    assert.deepEqual(beats[1]?.nodeIds, ["anchor-char"]);
    assert.deepEqual(beats[2]?.nodeIds, ["img-1", "vid-1"]);
    assert.equal(beats[2]?.edgeIds.includes("e-1"), true);
    assert.equal(beats[2]?.popIn, true);
    assert.deepEqual(beats[3]?.nodeIds, ["img-2", "vid-2"]);
    assert.deepEqual(beats[4]?.nodeIds, ["img-5", "vid-5"]);
    assert.equal(beats[5]?.overview, true);
    assert.equal(beats[5]?.nodeIds.length, allIds.length);
    assert.match(beats[5]?.hudText || "", /全景总览/);

    // Propose phase produces a single bird's-eye overview beat.
    const proposeBeats = buildAgentCameraBeats(
        {
            id: "act-prop",
            canvasId: "c1",
            op: "canvas.generation.propose",
            phase: "propose",
            callerKind: "assistant",
            clientLabel: "创作助手",
            summary: "准备生成方案与报价",
            focusNodeIds: ["img-1", "vid-1", "img-2", "vid-2"],
        },
        nodes,
        connections,
    );
    assert.equal(proposeBeats.length, 1);
    assert.equal(proposeBeats[0]?.overview, true);
    assert.equal(proposeBeats[0]?.edgeIds.includes("e-1"), true);
});

test("interpolateViewportFlyTo hits exact endpoints and arcs gently on long cross-canvas flights", () => {
    const size = { width: 1200, height: 800 };
    const from = { x: 400, y: 300, k: 0.9 };
    const farTo = { x: -2600, y: 300, k: 0.9 };
    assert.deepEqual(interpolateViewportFlyTo(from, farTo, 0, size, { arc: true }), from);
    assert.deepEqual(interpolateViewportFlyTo(from, farTo, 1, size, { arc: true }), farTo);

    const midArc = interpolateViewportFlyTo(from, farTo, 0.5, size, { arc: true });
    assert.equal(midArc.k < 0.88, true, `expected zoom-out dip mid-flight, got k=${midArc.k}`);

    const nearTo = { x: 320, y: 280, k: 0.9 };
    const midShort = interpolateViewportFlyTo(from, nearTo, 0.5, size, { arc: true });
    assert.equal(Math.abs(midShort.k - 0.9) < 0.001, true, `short hop should stay flat, got k=${midShort.k}`);

    // 超大画布低缩放区间 [0.05, 0.08) 内飞弧不应短暂向上“放大”。
    const lowFrom = { x: 0, y: 0, k: 0.06 };
    const lowTo = { x: -4000, y: 0, k: 0.06 };
    const lowMid = interpolateViewportFlyTo(lowFrom, lowTo, 0.5, size, { arc: true });
    assert.equal(lowMid.k <= 0.06 && lowMid.k >= 0.05, true, `low-scale arc should stay in [0.05, 0.06], got k=${lowMid.k}`);
});

test("resolveRenderedCanvasConnections keeps agent spotlight edges visible when showConnections is false and beats include createdEdgeIds", () => {
    const n1 = makeNode("n1", CanvasNodeType.Image, "角色三视图", 0, 100);
    const n2 = makeNode("n2", CanvasNodeType.Image, "镜 1 首帧", 900, 100);
    const display = [{ connection: { id: "edge-new-1", fromNodeId: "n1", toNodeId: "n2" }, from: n1, to: n2 }];

    assert.equal(resolveRenderedCanvasConnections(display, false, new Set(), null).length, 0);
    const withSpotlight = resolveRenderedCanvasConnections(display, false, new Set(), null, new Set(["edge-new-1"]));
    assert.equal(withSpotlight.length, 1);
    assert.equal(withSpotlight[0]?.connection.id, "edge-new-1");

    // 即使新连线尚未刷新进 connections 列表，canvas.edge.create 携带的 createdEdgeIds 也会直接进节拍 edgeIds。
    const edgeBeats = buildAgentCameraBeats(
        {
            id: "act-edge",
            canvasId: "c1",
            op: "canvas.edge.create",
            phase: "write",
            callerKind: "assistant",
            clientLabel: "创作助手",
            summary: "连接画布节点",
            focusNodeIds: ["n1", "n2"],
            createdEdgeIds: ["edge-new-1"],
        },
        [n1, n2],
        [],
    );
    assert.equal(edgeBeats.length, 1);
    assert.equal(edgeBeats[0]?.edgeIds.includes("edge-new-1"), true);
});

test("extractAgentPromptPreview chooses inline-draft vs below-media, protects loading/error cards, and never leaks internal IDs", () => {
    const anchor = makeNode("node-anchor-1", CanvasNodeType.Image, "主角定妆三视图", 0, 100);
    const emptyDraft: CanvasNodeData = {
        ...makeNode("node-shot-1", CanvasNodeType.Image, "镜 1 首帧", 900, 100),
        metadata: {
            prompt: "参考 @[node:node-anchor-1] 按 @[skill:14811816970252] 在深夜实验室工作",
            model: "beeftv::seedream-5.5",
            size: "16:9",
            seedreamOptimize: "standard",
        },
    };
    const loadingCard: CanvasNodeData = {
        ...makeNode("node-loading-1", CanvasNodeType.Image, "镜 2 首帧", 900, 560),
        metadata: {
            status: "loading",
            prompt: "正在生成中的节点",
            model: "beeftv::seedream-5.5",
        },
    };
    const errorCard: CanvasNodeData = {
        ...makeNode("node-error-1", CanvasNodeType.Video, "镜 5 视频", 1800, 560),
        metadata: {
            status: "error",
            prompt: "生成失败等待重试",
            model: "beeftv::minimax-h3",
        },
    };
    const renderedMedia: CanvasNodeData = {
        ...makeNode("node-vid-1", CanvasNodeType.Video, "镜 1 视频", 1800, 100),
        metadata: {
            content: "https://example.com/v1.mp4",
            composerContent: "镜头从 @[node:node-shot-1] 缓慢推进",
            model: "beeftv::minimax-h3",
            vquality: "768p",
            seconds: "7",
            videoH3Options: { prompt_expansion_mode: "balanced" },
            generateAudio: "true",
        },
    };
    const knownVoiceAudio: CanvasNodeData = {
        ...makeNode("node-aud-1", CanvasNodeType.Audio, "旁白 1", 900, 960),
        metadata: {
            prompt: "深夜十一点，实验室只剩一盏灯。",
            model: "beeftv::seed-audio-1.0",
            audioVoice: "zh_female_shuangkuaisisi_uranus_bigtts",
        },
    };
    const opaqueVoiceAudio: CanvasNodeData = {
        ...makeNode("node-aud-2", CanvasNodeType.Audio, "旁白 2", 1300, 960),
        metadata: {
            prompt: "第七十三次。",
            audioVoice: "custom_internal_speaker_99",
        },
    };
    const scriptNode: CanvasNodeData = {
        ...makeNode("node-script-1", CanvasNodeType.Script, "分镜", 0, 600),
        metadata: { content: "已有正文" },
    };

    const allNodes = [anchor, emptyDraft, loadingCard, errorCard, renderedMedia, knownVoiceAudio, opaqueVoiceAudio, scriptNode];
    const nodeById = new Map(allNodes.map((n) => [n.id, n]));
    const connections: CanvasConnection[] = [
        { id: "c1", fromNodeId: "node-anchor-1", toNodeId: "node-shot-1" },
        { id: "c2", fromNodeId: "node-shot-1", toNodeId: "node-vid-1" },
    ];

    const draftPreview = extractAgentPromptPreview(emptyDraft, nodeById, connections, "create", () => "Seedream 5.5");
    assert.equal(draftPreview?.placement, "inline-draft");
    assert.equal(draftPreview?.eyebrow, "写入提示词");
    assert.equal(draftPreview?.promptText, "参考 @主角定妆三视图 按 @技能 在深夜实验室工作");
    assert.equal(draftPreview?.promptText.includes("node-anchor-1"), false);
    assert.equal(draftPreview?.promptText.includes("14811816970252"), false);
    assert.deepEqual(draftPreview?.chips, ["Seedream 5.5", "16:9", "提示词增强", "1 个连线参考"]);

    // 生成中与失败态媒体卡必须走下方玻璃条，避免盖住进度条与重试面板。
    assert.equal(extractAgentPromptPreview(loadingCard, nodeById, connections, "edit")?.placement, "below-media");
    assert.equal(extractAgentPromptPreview(errorCard, nodeById, connections, "inspect")?.placement, "below-media");

    const mediaPreview = extractAgentPromptPreview(renderedMedia, nodeById, connections, "edit", () => "MiniMax H3");
    assert.equal(mediaPreview?.placement, "below-media");
    assert.equal(mediaPreview?.promptText, "镜头从 @镜 1 首帧 缓慢推进");
    assert.equal(mediaPreview?.chips.includes("MiniMax H3"), true);
    assert.equal(mediaPreview?.chips.includes("768p · 7s"), true);
    assert.equal(mediaPreview?.chips.includes("含原声"), true);

    // 真实音色 ID 映射为可读标签，未映射的不透明上游 ID 绝不外露。
    const knownVoicePreview = extractAgentPromptPreview(knownVoiceAudio, nodeById, connections, "create");
    assert.equal(knownVoicePreview?.placement, "below-media");
    assert.equal(knownVoicePreview?.chips.some((c) => c.includes("uranus_bigtts")), false);
    assert.equal(knownVoicePreview?.chips.some((c) => c.startsWith("音色 ")), true);

    const opaqueVoicePreview = extractAgentPromptPreview(opaqueVoiceAudio, nodeById, connections, "create");
    assert.equal(opaqueVoicePreview?.chips.some((c) => c.includes("custom_internal_speaker_99")), false);

    assert.equal(extractAgentPromptPreview(scriptNode, nodeById, connections, "create"), null);
});

test("resolveAgentSpotlightRenderState updates reactively after async canvas refresh and disables dimming on overview", () => {
    const anchor = makeNode("a1", CanvasNodeType.Image, "角色三视图", 0, 100);
    const blankShot1 = makeNode("s1", CanvasNodeType.Image, "镜 1 首帧", 900, 100);
    const shot2: CanvasNodeData = {
        ...makeNode("s2", CanvasNodeType.Image, "镜 2 首帧", 900, 620),
        metadata: { prompt: "主角特写", model: "beeftv::seedream-5.5" },
    };
    const connections: CanvasConnection[] = [{ id: "e1", fromNodeId: "a1", toNodeId: "s1" }];
    const beats = buildAgentCameraBeats(
        {
            id: "act-1",
            canvasId: "c1",
            op: "canvas.nodes.create",
            phase: "write",
            callerKind: "assistant",
            clientLabel: "创作助手",
            summary: "新增分镜",
            createdNodeIds: ["s1", "s2"],
            focusNodeIds: ["s1", "s2"],
        },
        [anchor, blankShot1, shot2],
        connections,
    );
    assert.equal(beats.length, 3);

    // SSE 到达瞬间 s1 仍是空白元数据：spotlight 不锁死 promptNodeId，等异步刷新补上提示词后同一 beat 立即响应展示。
    const closeupSpotlight = createAgentBeatSpotlight(beats[0]!, "beat-1-1");
    assert.equal(closeupSpotlight.spotlightActive, true);
    const beforeRefresh = resolveAgentSpotlightRenderState(
        closeupSpotlight,
        new Map([anchor, blankShot1, shot2].map((n) => [n.id, n])),
        connections,
    );
    assert.equal(beforeRefresh.promptPreview, null);
    assert.ok(beforeRefresh.cursorTarget && beforeRefresh.cursorTarget.x > blankShot1.position.x);

    const hydratedShot1: CanvasNodeData = {
        ...blankShot1,
        metadata: { prompt: "冷蓝实验室远景", model: "beeftv::seedream-5.5" },
    };
    const afterRefresh = resolveAgentSpotlightRenderState(
        closeupSpotlight,
        new Map([anchor, hydratedShot1, shot2].map((n) => [n.id, n])),
        connections,
    );
    assert.equal(afterRefresh.promptNode?.id, "s1");
    assert.equal(afterRefresh.promptPreview?.promptText, "冷蓝实验室远景");

    const overviewSpotlight = createAgentBeatSpotlight(beats[2]!, "beat-1-3");
    assert.equal(overviewSpotlight.spotlightActive, false);
    const overviewRender = resolveAgentSpotlightRenderState(
        overviewSpotlight,
        new Map([anchor, hydratedShot1, shot2].map((n) => [n.id, n])),
        connections,
    );
    assert.equal(overviewRender.promptPreview, null);
    assert.ok(overviewRender.cursorTarget && overviewRender.cursorTarget.x > hydratedShot1.position.x + hydratedShot1.width);
});

test("applyAgentSpotlightDimming highlights focused nodes + parent frames and clears stale attrs on empty/whitespace", () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevCss = (globalThis as Record<string, unknown>).CSS;
    (globalThis as Record<string, unknown>).window = {};
    (globalThis as Record<string, unknown>).CSS = { escape: (v: string) => v };

    try {
        const frameEl = createFakeElement();
        frameEl.dataset.nodeId = "frame-1";
        const childEl = createFakeElement();
        childEl.dataset.nodeId = "child-1";
        childEl.dataset.canvasParentId = "frame-1";
        const otherEl = createFakeElement();
        otherEl.dataset.nodeId = "other-1";
        const all = new Map([
            ["frame-1", frameEl],
            ["child-1", childEl],
            ["other-1", otherEl],
        ]);
        const container = {
            dataset: {} as Record<string, string | undefined>,
            querySelector: (selector: string) => {
                const match = /data-node-id="([^"]+)"/.exec(selector);
                return match ? (all.get(match[1]) ?? null) : null;
            },
            querySelectorAll: () =>
                [...all.values()].filter((el) => el.dataset.agentSpotlightFocus !== undefined),
        } as unknown as HTMLElement;

        applyAgentSpotlightDimming(container, ["child-1"], true, ["frame-1"]);
        assert.equal(container.dataset.agentSpotlight, "active");
        assert.equal(childEl.dataset.agentSpotlightFocus, "true");
        assert.equal(frameEl.dataset.agentSpotlightFocus, "true");
        assert.equal(otherEl.dataset.agentSpotlightFocus, undefined);

        // 传入空白数组或纯空白 ID 时必须彻底清理残留的 data-agent-spotlight-focus。
        applyAgentSpotlightDimming(container, ["   "], true);
        assert.equal(container.dataset.agentSpotlight, undefined);
        assert.equal(childEl.dataset.agentSpotlightFocus, undefined);
        assert.equal(frameEl.dataset.agentSpotlightFocus, undefined);
    } finally {
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else (globalThis as Record<string, unknown>).window = prevWindow;
        if (prevCss === undefined) delete (globalThis as Record<string, unknown>).CSS;
        else (globalThis as Record<string, unknown>).CSS = prevCss;
    }
});
