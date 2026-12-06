import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import {
    buildComplianceDeliveryReportMarkdown,
    buildHongguo13ItemDraft,
    buildProofVideoTimeline,
    collectCanvasTextSnippets,
    collectSubjectCardAudit,
    evaluateComplianceAndCraft,
    PLATFORM_PRESETS,
    SHOT_FAILURE_REASONS,
} from "../../plugin-packages/beeftv-plugin-drama-delivery/client/compliance-engine.js";
import {
    buildOmniReviewSegments,
    focusCanvasNode,
    loadDeliveryContext,
    probeTargetVideoMedia,
    runOmniDirectorReview,
    synthesizeAndSaveWeChatProofVideo,
    unwrapCanvasGetResponse,
    waitForRenderTask,
} from "../../plugin-packages/beeftv-plugin-drama-delivery/client/host-adapter.js";
import { activate, exportComplianceReportForCanvas } from "../../plugin-packages/beeftv-plugin-drama-delivery/client/index.js";
import { assertPluginOpPermission, READ_ONLY_PLUGIN_OPS } from "../src/lib/plugins/plugin-permissions";

describe("beeftv-plugin-drama-delivery", () => {
    test("package manifest declares valid permissions and host allows all required ops including canvas.ui.control & file.export", () => {
        const pkgPath = path.resolve(
            import.meta.dir,
            "../../plugin-packages/beeftv-plugin-drama-delivery/package.json",
        );
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        expect(pkg.name).toBe("beeftv-plugin-drama-delivery");
        const perms = new Set<string>(pkg.beeftv.permissions);

        expect(READ_ONLY_PLUGIN_OPS.has("project.bible.get")).toBe(true);
        expect(READ_ONLY_PLUGIN_OPS.has("canvas.digest")).toBe(true);
        expect(READ_ONLY_PLUGIN_OPS.has("canvas.ui.control")).toBe(true);
        expect(() => assertPluginOpPermission(pkg.name, perms, "project.bible.get")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "canvas.digest")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "canvas.ui.control")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "canvas.video.add_label")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "canvas.timeline.render_adhoc")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "media.check")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "media.review")).not.toThrow();
        expect(() => assertPluginOpPermission(pkg.name, perms, "file.export")).not.toThrow();
    });

    test("splits compliance admission vs craft checks, recognizes derivedKind=video_label, scans storyboard rows, and isolates workspace entities", () => {
        expect(PLATFORM_PRESETS.map((p) => p.id)).toEqual([
            "wechat-drama",
            "hongguo-douyin",
            "wechat-channels",
            "nrta-general",
        ]);
        expect(SHOT_FAILURE_REASONS.map((r) => r.code)).toEqual([
            "identity",
            "lipsync",
            "freeze",
            "blocking",
            "subtitle",
            "ai_label",
            "rights",
        ]);

        const canvasDoc = {
            id: "canvas-ep1",
            title: "第一集：雨夜来客",
            revision: 7,
            nodes: [
                {
                    id: "card-1",
                    type: "text",
                    title: "林晚",
                    metadata: {
                        workflowKind: "character",
                        characterAssetId: "entity-linwan",
                        entityCategory: "character",
                        entityVersion: 2,
                        entityLocked: true,
                        entityProjectExclusive: true,
                    },
                },
                {
                    id: "sb-1",
                    type: "text",
                    title: "第一集分镜表",
                    metadata: {
                        storyboard: {
                            rows: [
                                {
                                    shotNumber: 1,
                                    dialogue: "冷面霸总掏出黑卡，下一秒居然出现网络赌博广告",
                                    plotDescription: "雨夜咖啡馆推门特写",
                                },
                            ],
                        },
                    },
                },
                {
                    id: "vid-1",
                    type: "video",
                    title: "第一集成片（带角标）",
                    // Intentionally small canvas UI card size — must NOT be mistaken for video pixel resolution!
                    width: 360,
                    height: 640,
                    metadata: {
                        storageKey: "resource:res-vid-1",
                        durationMs: 42_000,
                        naturalWidth: 1080,
                        naturalHeight: 1920,
                        hasAudio: true,
                        derivedKind: "video_label",
                        labelText: "AI辅助制作",
                        model: "beeftv::seedance-2.0",
                        prompt: "林晚撑伞走进雨夜当铺",
                        boundEntityVersions: [{ assetId: "entity-linwan", title: "林晚", version: 1, versionLabel: "v1" }],
                    },
                },
            ],
        };
        const entities = [
            {
                id: "entity-linwan",
                kind: "entity",
                category: "character",
                title: "林晚",
                data: { version: 2, locked: true, projectExclusive: true, definition: { role: "女主" }, voice: { voiceKey: "zh-female" } },
            },
            // Unrelated entity from another project — MUST NOT leak into this project's audit!
            {
                id: "entity-other-show",
                kind: "entity",
                category: "character",
                title: "隔壁剧组路人甲",
                data: { version: 1, locked: false, definition: { role: "无关剧集" } },
            },
        ];

        const snippets = collectCanvasTextSnippets(canvasDoc, null);
        expect(snippets.some((s) => s.text.includes("网络赌博"))).toBe(true);

        const audit = collectSubjectCardAudit(canvasDoc, entities, null);
        expect(audit.cards.map((c) => c.assetId)).toEqual(["entity-linwan"]);
        expect(audit.staleShots.length).toBe(1);

        const evaluation = evaluateComplianceAndCraft({
            platform: "wechat-drama",
            canvasDoc,
            entities,
            bible: { title: "雨夜当铺", revision: 2, locked: false, logline: "雨夜当铺的神秘交易" },
            mediaOverview: { durationMs: 42_000, hasAudio: true },
            mediaCheck: { blackIntervals: [], silenceIntervals: [] },
        });

        expect(evaluation.summary.canExport).toBe(true);
        expect(evaluation.admissionChecks.find((c) => c.id === "duration")?.severity).toBe("red");
        expect(evaluation.admissionChecks.find((c) => c.id === "ai_label")?.severity).toBe("pass");
        expect(evaluation.admissionChecks.find((c) => c.id === "ai_label")?.detail).toContain("AI辅助制作");
        expect(evaluation.admissionChecks.find((c) => c.id === "content_redlines")?.severity).toBe("red");
        expect(evaluation.admissionChecks.find((c) => c.id === "homogenized_tropes")?.severity).toBe("yellow");
        expect(evaluation.craftChecks.find((c) => c.id === "stale_entity_shots")?.severity).toBe("yellow");
        expect(evaluation.craftChecks.find((c) => c.id === "bible_lock")?.severity).toBe("yellow");

        const report = buildComplianceDeliveryReportMarkdown({
            canvasDoc,
            evaluation,
            ignoredRedIds: evaluation.summary.unresolvedRedIds,
            shotDefectNotes: [{ nodeId: "vid-1", nodeTitle: "第一集成片（带角标）", reasonCode: "identity", comment: "00:12 眼镜框变化" }],
        });
        expect(report).toContain("[用户已选择忽略提醒继续导出]");
        expect(report).toContain("[身份漂移]");
        expect(report).not.toContain("已达红果 S");

        const draft13 = buildHongguo13ItemDraft({
            canvasDoc,
            siblingCanvases: [
                { canvasId: "canvas-ep1", title: "第1集" },
                { canvasId: "canvas-ep2", title: "第2集" },
            ],
            entities,
            evaluation,
        });
        expect(draft13.items).toHaveLength(13);
        expect(draft13.markdown).toContain("共 2 集");
        expect(draft13.markdown).toContain("`canvas-ep2`");
        expect(draft13.markdown).not.toContain("隔壁剧组路人甲");
    });

    test("host-adapter and activate() match real BeefTVPluginHost & Go contracts end-to-end", async () => {
        const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
        const contributed: Array<{ slot: string; payload: Record<string, unknown> }> = [];
        const notifications: Array<{ msg: string; level?: string }> = [];
        let waitPolls = 0;
        let savedFilename = "";
        let savedText = "";
        let nextSaveStatus: "cancelled" | "saved" = "cancelled";

        const stubHost = {
            React: { createElement: () => null },
            contribute(slot: string, payload: Record<string, unknown>) {
                contributed.push({ slot, payload });
                return () => {};
            },
            ui: {
                notify(msg: string, level?: string) {
                    notifications.push({ msg, level });
                },
            },
            context: {
                getCanvasId: () => "c-1",
            },
            ops: {
                async call(op: string, params: Record<string, unknown>) {
                    calls.push({ op, params });
                    if (op === "canvas.get") {
                        return {
                            canvasId: "c-1",
                            canvas: {
                                id: "c-1",
                                title: "第1集：夜雨",
                                revision: 12,
                                nodes: [
                                    {
                                        id: "v-1",
                                        type: "video",
                                        title: "主成片",
                                        width: 320,
                                        height: 540,
                                        metadata: {
                                            storageKey: "resource:res-v1",
                                            // Deliberately omit durationMs on node metadata to prove mediaOverview supplies it!
                                            naturalWidth: 1080,
                                            naturalHeight: 1920,
                                        },
                                    },
                                ],
                            },
                        };
                    }
                    if (op === "asset.list") {
                        expect(params.kind).toBe("entity");
                        return { assets: [] };
                    }
                    if (op === "project.bible.get") {
                        return { bible: { title: "雨夜当铺", revision: 3, locked: true } };
                    }
                    if (op === "project.canvas.search") {
                        expect(params.limit).toBeUndefined();
                        expect(params.pageSize).toBe(20);
                        if (params.page === 1) {
                            return {
                                items: [{ canvasId: "c-1", title: "第1集" }, { canvasId: "c-2", title: "第2集" }],
                                hasMore: true,
                            };
                        }
                        return {
                            items: [{ canvasId: "c-3", title: "第3集" }],
                            hasMore: false,
                        };
                    }
                    if (op === "media.overview") {
                        return {
                            durationMs: 360_000,
                            hasVideo: true,
                            hasAudio: true,
                            source: { canvasId: "c-1", nodeId: "v-1", resourceId: "res-v1", version: "sha256:abc123" },
                        };
                    }
                    if (op === "media.check") {
                        expect(params.expectedVersion).toBe("sha256:abc123");
                        expect(params.startMs).toBe(0);
                        expect(params.endMs).toBe(300_000);
                        return { blackIntervals: [], silenceIntervals: [] };
                    }
                    if (op === "canvas.ui.control") {
                        expect(params.action).toBe("focus_node");
                        return { ok: true };
                    }
                    if (op === "canvas.timeline.render_adhoc") {
                        const tl = params.timeline as { clips: Array<{ kind: string; durationMs: number }> };
                        expect(tl.clips.some((c) => c.kind === "video" && c.durationMs === 14_000)).toBe(true);
                        return { taskId: "task-proof-1", status: "queued", local: true, charged: false };
                    }
                    if (op === "task.get") {
                        waitPolls += 1;
                        if (waitPolls === 1) {
                            return { taskId: "task-proof-1", status: "running", progress: 45, outputs: [] };
                        }
                        return {
                            taskId: "task-proof-1",
                            status: "succeeded",
                            progress: 100,
                            outputs: [{ resourceId: "res-proof-mp4" }],
                        };
                    }
                    if (op === "task.wait") {
                        expect(params.timeoutSeconds).toBeUndefined();
                        expect(Number(params.timeoutMs)).toBeLessThanOrEqual(25_000);
                        waitPolls += 1;
                        if (waitPolls === 1) {
                            return {
                                tasks: [{ taskId: "task-proof-1", status: "running", state: "pending", outputs: [] }],
                                pending: 1,
                                timedOut: true,
                            };
                        }
                        return {
                            tasks: [
                                {
                                    taskId: "task-proof-1",
                                    status: "succeeded",
                                    state: "completed",
                                    outputs: [{ resourceId: "res-proof-mp4" }],
                                },
                            ],
                            pending: 0,
                            completed: 1,
                        };
                    }
                    throw new Error(`unexpected op ${op}`);
                },
            },
            assets: {
                list: () => [],
                async uploadResourceBlob(_blob: Blob, kind: string) {
                    expect(kind).toBe("image");
                    const id = `res-slide-${Math.random().toString(36).slice(2, 6)}`;
                    return { resourceId: id, url: `/api/resources/${id}/file`, storageKey: `resource:${id}`, bytes: 128, mimeType: "image/png" };
                },
            },
            media: {
                async getMediaBlob(_key: string) {
                    return new Blob([new Uint8Array([0, 0, 0, 24])], { type: "video/mp4" });
                },
                async saveBlobToDisk(fileName: string, blob: Blob) {
                    expect(typeof fileName).toBe("string");
                    expect(blob instanceof Blob).toBe(true);
                    savedFilename = fileName;
                    savedText = await blob.text();
                    return nextSaveStatus;
                },
            },
        };

        // Verify activate() registers all 4 real SDK slots cleanly via host.contribute(...)
        const cleanup = activate(stubHost);
        expect(contributed.map((c) => c.slot)).toEqual([
            "canvas.sidePanel",
            "timeline.toolbar",
            "timeline.export",
            "app.command",
        ]);
        expect(typeof contributed[0].payload.component).toBe("function");
        expect(typeof contributed[3].payload.handler).toBe("function");

        const unwrapped = unwrapCanvasGetResponse(await stubHost.ops.call("canvas.get", { canvasId: "c-1" }));
        expect(unwrapped.revision).toBe(12);
        expect(unwrapped.canvasDoc?.nodes).toHaveLength(1);

        const ctxData = await loadDeliveryContext(stubHost, "c-1", "");
        expect(ctxData.revision).toBe(12);
        expect(ctxData.siblingCanvases.map((e) => e.canvasId)).toEqual(["c-1", "c-2", "c-3"]);
        expect(ctxData.mediaOverview?.durationMs).toBe(360_000);
        expect(ctxData.mediaCheck).toEqual({ blackIntervals: [], silenceIntervals: [] });
        expect(ctxData.mediaProbeError).toBe("");

        const focusRes = await focusCanvasNode(stubHost, "c-1", "v-1");
        expect(focusRes.ok).toBe(true);

        const evaluation = evaluateComplianceAndCraft({
            platform: "wechat-drama",
            canvasDoc: ctxData.canvasDoc,
            siblingCanvases: ctxData.siblingCanvases,
            bible: ctxData.bible,
            mediaOverview: ctxData.mediaOverview,
            mediaCheck: ctxData.mediaCheck,
            selectedVideoNode: ctxData.chosenVideo,
        });
        const cancelledOutcome = await synthesizeAndSaveWeChatProofVideo({
            host: stubHost,
            canvasId: "c-1",
            ctxData,
            evaluation,
            renderSlides: async () => [new Blob(["s1"]), new Blob(["s2"]), new Blob(["s3"]), new Blob(["s4"])],
        });
        expect(cancelledOutcome.status).toBe("cancelled");
        expect(waitPolls).toBe(2);

        waitPolls = 0;
        nextSaveStatus = "saved";
        const savedOutcome = await synthesizeAndSaveWeChatProofVideo({
            host: stubHost,
            canvasId: "c-1",
            ctxData,
            evaluation,
            renderSlides: async () => [new Blob(["s1"]), new Blob(["s2"]), new Blob(["s3"]), new Blob(["s4"])],
        });
        expect(savedOutcome.status).toBe("saved");
        expect(savedOutcome.resourceId).toBe("res-proof-mp4");
        expect(savedFilename).toContain("微信12-01-AI制作证明视频.mp4");

        // Trigger app.command handler and verify report export records unresolved redlines
        await (contributed[3].payload.handler as () => Promise<void>)();
        expect(savedText).toContain("[用户已选择忽略提醒继续导出]");
        expect(notifications.some((n) => n.level === "success")).toBe(true);

        const exported = await exportComplianceReportForCanvas(stubHost, "c-1");
        expect(exported.ignoredRedIds).toContain("ai_label");
        cleanup();
    });

    test("probeTargetVideoMedia surfaces errors cleanly and waitForRenderTask rejects failed tasks", async () => {
        const failHost = {
            ops: {
                async call(op: string) {
                    if (op === "media.overview") {
                        return { durationMs: 65_000, hasAudio: true, source: { version: "v1" } };
                    }
                    if (op === "media.check") {
                        throw new Error("ffmpeg unavailable");
                    }
                    if (op === "task.wait") {
                        return { tasks: [{ taskId: "t-fail", status: "failed", state: "failed", error: "codec error" }] };
                    }
                    return null;
                },
            },
        };
        const probed = await probeTargetVideoMedia(failHost, "c-1", "v-1");
        expect(probed.mediaOverview?.durationMs).toBe(65_000);
        expect(probed.mediaCheck).toBeNull();
        expect(probed.probeError).toContain("ffmpeg unavailable");

        await expect(waitForRenderTask(failHost, "t-fail")).rejects.toThrow("codec error");
    });

    test("buildProofVideoTimeline builds valid 34s editing.Project v2 timeline with 4 PNG slides + real video excerpt", () => {
        const timeline = buildProofVideoTimeline({
            slideResourceIds: ["res-s1", "res-s2", "res-s3", "res-s4"],
            videoClip: { resourceId: "res-ep1", title: "第一集成片", durationMs: 65_000 },
        });
        expect(timeline.version).toBe(2);
        expect(timeline.tracks).toHaveLength(1);
        expect(timeline.clips).toHaveLength(5);
        expect(timeline.durationMs).toBeGreaterThanOrEqual(30_000);
        expect(timeline.durationMs).toBeLessThanOrEqual(42_000);
        expect(timeline.clips[4].kind).toBe("video");
        expect(timeline.clips[4].directMedia.storageKey).toBe("resource:res-ep1");
    });

    test("collectSubjectCardAudit recognizes agent-created cards scoped to canvasId or canvas media while still excluding foreign workspace cards", () => {
        const canvasDoc = {
            id: "canvas-watchshop",
            projectId: "proj-watchshop",
            title: "旧表铺的秘密",
            nodes: [
                {
                    id: "img-ref-1",
                    type: "image",
                    title: "定妆图 · 沈清歌",
                    metadata: { storageKey: "resource:res-char-portrait", model: "beeftv::dola-seedream-5-0-flash-260915" },
                },
                {
                    id: "aud-vo-1",
                    type: "audio",
                    title: "镜 1 · 旁白",
                    metadata: { model: "beeftv::minimax-speech-2.8-hd" },
                },
            ],
        };
        const entities = [
            {
                id: "ent-by-canvas",
                kind: "entity",
                category: "environment",
                title: "老城区旧表铺",
                metadata: { canvasId: "canvas-watchshop" },
                data: { version: 1, locked: true, projectExclusive: true, representations: [] },
            },
            {
                id: "ent-by-media",
                kind: "entity",
                category: "character",
                title: "沈清歌",
                metadata: { projectName: "旧表铺的秘密" },
                data: {
                    version: 1,
                    locked: true,
                    projectExclusive: true,
                    representations: [{ resourceId: "res-char-portrait", storageKey: "resource:res-char-portrait" }],
                },
            },
            {
                id: "ent-foreign-canvas",
                kind: "entity",
                category: "character",
                title: "无关项目角色",
                metadata: { canvasId: "canvas-other-project" },
                data: {
                    version: 1,
                    locked: false,
                    representations: [{ resourceId: "res-char-portrait", storageKey: "resource:res-char-portrait" }],
                },
            },
            {
                id: "ent-foreign-project",
                kind: "entity",
                category: "prop",
                title: "其他剧组道具",
                metadata: { projectId: "proj-other-drama" },
                data: {
                    version: 1,
                    locked: false,
                    representations: [{ resourceId: "res-char-portrait", storageKey: "resource:res-char-portrait" }],
                },
            },
        ];

        const audit = collectSubjectCardAudit(canvasDoc, entities, null);
        expect(audit.cards.map((c: { assetId: string }) => c.assetId).sort()).toEqual(["ent-by-canvas", "ent-by-media"]);
        expect(audit.cards.every((c: { locked: boolean }) => c.locked)).toBe(true);

        const draft = buildHongguo13ItemDraft({ canvasDoc, subjectAudit: audit });
        expect(draft.markdown).toContain("beeftv::minimax-speech-2.8-hd");
        expect(draft.markdown).toContain("沈清歌");
        expect(draft.markdown).toContain("老城区旧表铺");
        expect(draft.markdown).not.toContain("无关项目角色");
        expect(draft.markdown).not.toContain("其他剧组道具");
    });

    test("evaluates freezeIntervals & loudnessLufs from media.check and runs segmented Omni director review", async () => {
        const canvasDoc = {
            id: "canvas-quality",
            title: "旧表铺的秘密",
            nodes: [
                {
                    id: "vid-master",
                    type: "video",
                    title: "成片 · AI生成",
                    metadata: {
                        derivedKind: "video_label",
                        labelText: "AI生成",
                        durationMs: 31_000,
                        naturalWidth: 1080,
                        naturalHeight: 1920,
                        storageKey: "resource:res-master",
                    },
                },
            ],
        };
        const evalResult = evaluateComplianceAndCraft({
            platform: "hongguo-douyin",
            canvasDoc,
            mediaOverview: { durationMs: 31_000, hasAudio: true, source: { version: "sha256:v1" } },
            mediaCheck: {
                blackIntervals: [],
                silenceIntervals: [{ startMs: 27_100, endMs: 31_000 }],
                freezeIntervals: [
                    { startMs: 300, endMs: 2_500 },
                    { startMs: 25_200, endMs: 30_800 },
                ],
                loudnessLufs: -23.6,
                truePeakDbfs: -8.4,
            },
        });
        const freezeCheck = evalResult.craftChecks.find((c: { id: string }) => c.id === "freeze_health");
        const loudCheck = evalResult.craftChecks.find((c: { id: string }) => c.id === "loudness_health");
        const audioCheck = evalResult.admissionChecks.find((c: { id: string }) => c.id === "audio_health");
        expect(freezeCheck?.severity).toBe("yellow");
        expect(freezeCheck?.detail).toContain("00:25–00:30");
        expect(freezeCheck?.detail).toContain("5.6 秒");
        expect(loudCheck?.severity).toBe("yellow");
        expect(loudCheck?.detail).toContain("-23.6 LUFS");
        expect(audioCheck?.severity).toBe("yellow");

        const plan31 = buildOmniReviewSegments(31_000);
        expect(plan31.truncated).toBe(false);
        expect(plan31.segments.length).toBe(3);
        expect(plan31.reviewedUntilMs).toBe(31_000);

        const planLong = buildOmniReviewSegments(120_000);
        expect(planLong.truncated).toBe(true);
        expect(planLong.segments.length).toBe(6);

        const calls: Array<{ startMs: number; endMs: number }> = [];
        const stubHost = {
            ops: {
                async call(op: string, params: Record<string, unknown>) {
                    expect(op).toBe("media.review");
                    expect(params.mode).toBe("video");
                    expect(params.expectedVersion).toBe("sha256:v1");
                    calls.push({ startMs: Number(params.startMs), endMs: Number(params.endMs) });
                    return {
                        review: {
                            model: "qwen3.8-omni-flash",
                            requestId: `req-${calls.length}`,
                            observations: `片段 ${calls.length} 发现静帧与缺雨声。`,
                        },
                    };
                },
            },
        };
        const omni = await runOmniDirectorReview({
            host: stubHost,
            canvasId: "canvas-quality",
            nodeId: "vid-master",
            mediaOverview: { durationMs: 31_000, source: { version: "sha256:v1" } },
        });
        expect(omni.model).toBe("qwen3.8-omni-flash");
        expect(omni.segments).toHaveLength(3);
        expect(calls[0]).toEqual({ startMs: 0, endMs: 12_000 });
        expect(calls[2].endMs).toBe(31_000);

        const md = buildComplianceDeliveryReportMarkdown({
            canvasDoc,
            evaluation: evalResult,
            omniReview: omni,
        });
        expect(md).toContain("AI 导演音画审片意见（qwen3.8-omni-flash）");
        expect(md).toContain("片段 1 发现静帧与缺雨声。");

        // Early cancellation stops further paid media.review calls after segment 1.
        let cancelledCalls = 0;
        let abortNow = false;
        const cancelledOutcome = await runOmniDirectorReview({
            host: {
                ops: {
                    async call() {
                        cancelledCalls += 1;
                        abortNow = true;
                        return { review: { model: "qwen3.8-omni-flash", observations: "seg1" } };
                    },
                },
            },
            canvasId: "canvas-quality",
            nodeId: "vid-master",
            mediaOverview: { durationMs: 31_000, source: { version: "sha256:v1" } },
            isCancelled: () => abortNow,
        });
        expect(cancelledOutcome.cancelled).toBe(true);
        expect(cancelledCalls).toBe(1);
    });
});
