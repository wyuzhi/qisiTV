import { expect, test } from "bun:test";
import { QISI_API_BASE_URL, qisiModelCapabilities } from "@/lib/likeai-service";
import { qisiVideoModels, parseVideoBilling, videoPrice, videoBillText, isQisiVideoOrder, type VideoApproval } from "@/lib/qisi-video";
import { submitGenerationCommand } from "@/services/api/generation-submission";
import type { CreateTaskInput } from "@/services/api/task-center";
import { likeAIInput, buildLikeAICreateBody } from "@/services/browser-likeai-client";
import { inspectBrowserLikeAIReferences } from "@/services/browser-likeai-references";
import { createBrowserLikeAITaskService, fetchBrowserLikeAIArtifact, type BrowserLikeAITaskRecord } from "@/services/browser-likeai-tasks";

const key = "customer-test-value";
const prompt = "黎明的海面。";
const config = {
    model: "qisi_seedance_2_0_mini", apiFormat: "likeai", interfaceType: "likeai-video", baseUrl: QISI_API_BASE_URL,
    channelId: "qisi", videoSeconds: "4", vquality: "480p", size: "16:9", videoGenerateAudio: false,
};
const command: CreateTaskInput = { projectId: "local-film", prompt, type: "canvas_video", input: {
    config, mode: "video", prompt, metadata: { clientOperationId: "camera-1", videoStartFrameNodeId: "a", videoEndFrameNodeId: "b" },
    referenceImages: [{ id: "b" }, { id: "a" }],
} };

function fixture(mode: "cancel" | "disconnect" | "rejected" | "noquote" | "review" | "refund" | "expensive" | "wrongId" | "happy") {
    const calls: string[] = [], previews: VideoApproval[] = [];
    const records = new Map<string, BrowserLikeAITaskRecord>();
    let id = "";
    const fetchImpl = (async (url: string, init: RequestInit) => {
        const path = String(url).replace("/api-service/qisi/video", "");
        calls.push((init.method || "GET") + " " + path);
        expect(init.credentials).toBe("omit");
        expect(init.redirect).toBe("error");
        expect(init.cache).toBe("no-store");
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + key);
        if (path === "/quote") {
            if (mode === "noquote") throw new Error("invalid credentials with sensitive content");
            expect(typeof init.body).toBe("string");
            const spec = JSON.parse(String(init.body));
            expect(spec.prompt).toBeUndefined();
            expect(spec.image_sha256).toHaveLength(2);
            expect(spec.generate_audio).toBe(false);
            expect(spec.mode).toBe("frames");
            id = spec.order_id;
            expect(isQisiVideoOrder(id)).toBeTrue();
            return Response.json({ code: 200, data: { order_id: id, approval: "b".repeat(64), amount_milli_yuan: mode === "expensive" ? -1 : 748, expires_at: Math.floor(Date.now() / 1000) + 60 } });
        }
        if (path === "/orders") {
            expect(previews).toHaveLength(1);
            expect([...records.values()][0].task.providerRequestId).toBe(id);
            expect(init.body).toBeInstanceOf(FormData);
            const meta = JSON.parse(String((init.body as FormData).get("metadata")));
            expect(meta.prompt).toBe(prompt);
            const images = (init.body as FormData).getAll("image") as File[];
            expect(await Promise.all(images.map(file => file.text()))).toEqual(["a", "b"]);
            if (mode === "disconnect") throw new Error("lost response");
            if (mode === "rejected") return Response.json({ code: 409, error: "approval_changed" }, { status: 409 });
            return Response.json({ code: 200, data: { task_id: id, status: "queued", billing_status: "reserved", quoted_milli_yuan: 748, billed_milli_yuan: 0 } });
        }
        expect(path).toBe("/orders/" + id);
        const status = mode === "review" ? "review" : mode === "refund" ? "failed" : "completed";
        return Response.json({ code: 200, data: {
            task_id: mode === "wrongId" ? "qv_" + "e".repeat(32) : id, status,
            billing_status: status === "completed" ? "charged" : status === "review" ? "reserved" : "refunded",
            quoted_milli_yuan: 748, billed_milli_yuan: status === "completed" ? 660 : 0,
        } });
    }) as typeof fetch;
    const open = () => createBrowserLikeAITaskService({
        store: {
            get: async id => structuredClone(records.get(id) || null),
            put: async record => { records.set(record.task.id, structuredClone(record)); },
            all: async () => structuredClone([...records.values()]),
            remove: async id => { records.delete(id); },
        },
        lock: async (_, action) => action(),
        credential: async () => key,
        inspectReferences: (input, signal) => inspectBrowserLikeAIReferences(input, signal, async ref => new Blob([ref.id!], { type: "image/png" })),
        request: async () => { throw new Error("must not fall back to the legacy protocol"); },
        reference: async () => { throw new Error("no separate uploads before approval"); },
        hasArtifact: async () => true,
        videoFetch: fetchImpl,
        confirmVideo: async preview => {
            previews.push(preview);
            if (mode === "cancel") throw new DOMException("user declined", "AbortError");
        },
        download: async (value, _, provider) => {
            expect(provider).toBe(id);
            return { ...value, video: { storageKey: "video:local:test", url: "https://example.test/old?signature=hidden" } };
        },
    });
    const create = () => submitGenerationCommand(command, "camera-1", input => open().create(input), async () => undefined);
    return { calls, previews, records, open, create };
}

test("declining a price or missing a quote never enters shared submission recovery", async () => {
    for (const mode of ["cancel", "noquote", "expensive"] as const) {
        const f = fixture(mode);
        await expect(f.create()).rejects.toMatchObject({ status: 400, retryable: false });
        expect(f.calls).toEqual(["POST /quote"]);
        expect(f.previews).toHaveLength(mode === "cancel" ? 1 : 0);
        expect(f.records.size).toBe(0);
    }
});

test("one explicit confirmation binds frame order and amount and survives a dropped receipt or reload", async () => {
    for (const mode of ["happy", "disconnect"] as const) {
        const f = fixture(mode);
        const task = await f.create();
        expect(f.previews[0]).toMatchObject({ duration: 4, resolution: "480p", aspectRatio: "16:9", images: 2, audio: false, frames: true, amount: 748 });
        expect((await f.create()).id).toBe(task.id);
        const done = await f.open().query(task.id);
        expect(done.status).toBe("succeeded");
        expect(videoBillText(done.videoBilling!)).toBe("已扣款 ¥0.66，已退差额 ¥0.088");
        expect(f.calls).toEqual(["POST /quote", "POST /orders", "GET /orders/" + task.providerRequestId]);
        const stored = JSON.stringify([...f.records.values()]);
        for (const credential of ["approval", key, "signature=", "b".repeat(64)]) expect(stored).not.toContain(credential);
        expect(stored).toContain("video:local:test");
    }
});

test("price rejection, review, refund and mismatched ID never authorize another order", async () => {
    for (const mode of ["rejected", "review", "refund", "wrongId"] as const) {
        const f = fixture(mode);
        const task = await f.create();
        const current = await f.open().query(task.id);
        if (mode === "rejected") expect(current.stage).toBe("submission_rejected");
        if (mode === "review") expect(current.errorCode).toBe("qisi_order_review");
        if (mode === "refund") expect(current.error).toContain("已全额退回");
        if (mode === "wrongId") expect(current.status).toBe("queued");
        await f.create();
        expect(f.calls.filter(call => call === "POST /orders")).toHaveLength(1);
    }
});

test("paid video fetches only the authenticated same-origin artifact, never a provider URL", async () => {
    const id = "qv_" + "a".repeat(32);
    const calls: string[] = [];
    const blob = await fetchBrowserLikeAIArtifact({
        providerId: id, index: 0, kind: "video", apiKey: key, baseUrl: QISI_API_BASE_URL,
        url: "https://invalid.example/untrusted",
        fetchImpl: (async (url: string, init: RequestInit) => {
            calls.push(String(url));
            expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + key);
            expect(init.redirect).toBe("error");
            return new Response("....ftypisom............", { headers: { "Content-Type": "video/mp4" } });
        }) as typeof fetch,
    });
    expect(blob.type).toBe("video/mp4");
    expect(calls).toEqual(["/api-service/qisi/video/orders/" + id + "/video"]);
});

test("public prices are integer thousandths of a yuan and fixed durations follow each model", () => {
    expect(videoPrice(748)).toBe("¥0.748");
    expect(videoPrice(1000)).toBe("¥1.00");
    expect(parseVideoBilling({ state: "charged", quoted: 2, billed: 4 })).toBeUndefined();
    expect(parseVideoBilling({ state: "refunded", quoted: 2, billed: 1 })).toBeUndefined();
    for (const m of qisiVideoModels) {
        const profile = qisiModelCapabilities(m.id).video!;
        expect(profile.duration.max).toBe(m.maxSeconds);
        expect(profile.resolutions).toEqual(m.resolutions);
        expect(profile.references.maxVideos).toBe(0);
        for (const seconds of [0, -1, 4.5, m.maxSeconds + 1]) {
            expect(() => likeAIInput({ ...command.input, config: { ...config, model: m.id, videoSeconds: seconds } })).toThrow("时长");
        }
        expect(() => buildLikeAICreateBody(likeAIInput({ ...command.input, config: { ...config, model: m.id } }))).toThrow("先确认");
    }
});
