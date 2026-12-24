import { describe, expect, test } from "bun:test";
import { LikeAIRequestError, browserLikeAIRequest, buildLikeAICreateBody, likeAIInput, parseLikeAIResponse } from "../src/services/browser-likeai-client";
import { createBrowserLikeAITaskService, fetchBrowserLikeAIArtifact, restoreBrowserTaskReceiptsFromFolder, type BrowserLikeAITaskRecord, type BrowserLikeAITaskStore } from "../src/services/browser-likeai-tasks";
import { readFolderTaskReceipts, writeFolderTaskReceipt } from "../src/services/browser-task-folder-receipts";
import type { ProjectDirectoryHandle } from "../src/services/browser-project-folder";
import { LIKEAI_SECURE_TRANSPORT_PAUSED, LIKEAI_SECURE_TRANSPORT_MESSAGE, OFFICIAL_LIKEAI_BASE_URL } from "../src/lib/likeai-service";
import type { CanvasProject } from "../src/stores/canvas/use-canvas-store";
import { BROWSER_REFERENCE_UPLOAD_LIMIT, inspectBrowserLikeAIReferences } from "../src/services/browser-likeai-references";
import type { CreateTaskInput } from "../src/services/api/task-center";
import { prepareBackendGenerationTask, backendProviderConfig } from "../src/services/api/generation-task";
import { createModelChannel, defaultConfig, encodeChannelModel } from "../src/stores/use-config-store";

function request(overrides: Record<string, unknown> = {}): CreateTaskInput {
    return { projectId: "canvas-1", type: "canvas_video", prompt: "scene", input: {
        mode: "video", prompt: "scene", config: { channelId: "likeai", apiFormat: "likeai", interfaceType: "likeai-video", baseUrl: "https://task.likeai.pro/task-api", apiKey: "test-api-key", model: "doubao_seedance_2_5", size: "adaptive", videoSeconds: "5", vquality: "720p", videoGenerateAudio: true },
        metadata: { nodeId: "node-1", clientOperationId: "operation-1", batchIndex: 0, apiKey: "must-not-persist", providerOptions: { "likeai-video": { body: { private_field: "must-not-persist" } } } },
        ...overrides,
    } };
}

function receiptDirectory() {
    const files = new Map<string, string>();
    const file = (name: string) => ({
        kind: "file" as const, name, getFile: async () => new File([files.get(name) ?? ""], name),
        createWritable: async () => ({ write: async (body: Blob | string) => { files.set(name, typeof body === "string" ? body : await body.text()); }, close: async () => {}, abort: async () => {} }),
    });
    const directory: ProjectDirectoryHandle = {
        kind: "directory", name: "temporary", getDirectoryHandle: async () => directory, getFileHandle: async (name) => file(name),
        values: async function* () { for (const name of files.keys()) yield file(name); }, queryPermission: async () => "granted", requestPermission: async () => "granted",
    };
    return { directory, files };
}

function fixture(options: { receive?: () => Promise<void>; request?: (path: string, init?: RequestInit) => Promise<Record<string, unknown>>; downloadFails?: boolean; storeFails?: boolean; withProjectWriteLock?: Parameters<typeof createBrowserLikeAITaskService>[0]["withProjectWriteLock"]; reference?: Parameters<typeof createBrowserLikeAITaskService>[0]["reference"]; stored?: (record: BrowserLikeAITaskRecord) => void; assertOwner?: () => void } = {}) {
    const records = new Map<string, BrowserLikeAITaskRecord>();
    const calls: string[] = [];
    const requests: Array<{ path: string; method?: string; body?: Record<string, unknown> }> = [];
    let sequence = 0;
    let downloadFails = options.downloadFails || false;
    let artifactPresent = false;
    const store: BrowserLikeAITaskStore = {
        get: async (id) => structuredClone(records.get(id) || null),
        all: async () => structuredClone([...records.values()]),
        put: async (record) => { if (options.storeFails) throw new Error("storage unavailable"); records.set(record.task.id, structuredClone(record)); options.stored?.(record); },
        remove: async (id) => { records.delete(id); },
    };
    const tails = new Map<string, Promise<unknown>>();
    const lock = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
        const operation = (tails.get(name) || Promise.resolve()).catch(() => undefined).then(action);
        tails.set(name, operation);
        try { return await operation; } finally { if (tails.get(name) === operation) tails.delete(name); }
    };
    const dependencies = {
        store, lock, withProjectWriteLock: options.withProjectWriteLock, assertOwner: options.assertOwner,
        id: () => `id-${++sequence}`,
        now: () => "2026-09-28T00:00:00.000Z",
        credential: async () => "current-api-key",
        hasArtifact: async () => artifactPresent,
        reference: options.reference || (async (ref: Record<string, unknown>) => ({ ...ref, url: "https://media.example/reference.png" })),
        request: async (path: string, _apiKey: string, init?: RequestInit) => {
            calls.push(path);
            requests.push({ path, method: init?.method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
            expect(records.size).toBeGreaterThan(0);
            if (options.request) return options.request(path, init);
            return path === "/task/create_task" ? { code: 200, data: { task_id: "provider-1", status: "queued" } }
                : { code: 200, data: { task_id: "provider-1", status: "completed", result: { videos: ["https://media.example/result.mp4"] } } };
        },
        download: async (result: { mode?: string; video?: { dataUrl: string }; images?: Array<{ dataUrl: string }> }) => {
            calls.push("download");
            await options.receive?.();
            if (downloadFails) throw new Error("CORS / quota");
            artifactPresent = true;
            if (result.images) return { ...result, images: result.images.map((image, index) => ({ ...image, storageKey: "image:local:" + index })) } as never;
            return { ...result, video: { ...result.video!, storageKey: "video:local:result", mimeType: "video/mp4", bytes: 100 } } as never;
        },
    };
    const service = createBrowserLikeAITaskService(dependencies);
    return { records, calls, requests, store, service, reopen: () => createBrowserLikeAITaskService(dependencies), allowDownloads: () => { downloadFails = false; }, evictArtifact: () => { artifactPresent = false; } };
}

describe("LikeAI browser protocol", () => {
    test("preflights all local media kinds, including the exact byte boundary, and skips online links", async () => {
        const limit = BROWSER_REFERENCE_UPLOAD_LIMIT;
        const blob = new Blob([new Uint8Array(limit + 1)]);
        const files = { large: blob, atLimit: blob.slice(0, limit) };
        const online = { url: "https://fixture.example/remote", storageKey: "do-not-read" };
        const local = { storageKey: "large" };
        const atLimit = { storageKey: "atLimit" };
        const input = likeAIInput(request({
            referenceImages: [online, atLimit, local], referenceVideos: [local, online], referenceAudios: [online, local],
        }).input);
        const read = async (ref: { storageKey?: string }) => {
            expect(ref.storageKey).not.toBe("do-not-read");
            return files[ref.storageKey as keyof typeof files];
        };
        await expect(inspectBrowserLikeAIReferences(input, undefined, read)).rejects.toMatchObject({
            status: 400, reason: "reference_media_requires_url", details: { maxUploadBytes: limit, requiredReferences: [
                { kind: "image", index: 2, bytes: limit + 1 }, { kind: "video", index: 0, bytes: limit + 1 }, { kind: "audio", index: 1, bytes: limit + 1 },
            ] },
        });
        const admitted = await inspectBrowserLikeAIReferences({ ...input, referenceImages: [online, atLimit], referenceVideos: [], referenceAudios: [] }, undefined, read);
        expect(admitted.size).toBe(1);
        expect(admitted.get(atLimit)).toBe(files.atLimit);
    });

    test("an unreadable local reference is a definite pre-submission rejection", async () => {
        const input = likeAIInput(request({ referenceVideos: [{ storageKey: "missing" }] }).input);
        await expect(inspectBrowserLikeAIReferences(input, undefined, async () => { throw new TypeError("blob unavailable"); }))
            .rejects.toMatchObject({ status: 400, retryable: false });
    });

    test("keeps the selected model and explicit frame roles, and maps model-specific audio options", () => {
        const input = likeAIInput(request({ referenceImages: [{ id: "first", url: "https://media.example/first.png" }, { id: "ref", url: "https://media.example/ref.png" }], metadata: { videoStartFrameNodeId: "first", providerOptions: { "likeai-video": { body: { api_name: "wrong" }, duration: -1, kwargs: { off_peak: true } } } } }).input);
        const body = buildLikeAICreateBody(input);
        expect(body.api_name).toBe("doubao_seedance_2_5");
        expect(body.first_image_url).toBe("https://media.example/first.png");
        expect(body.image_urls).toEqual(["https://media.example/ref.png"]);
        expect(body.duration).toBe(-1);
        expect(body.kwargs).toEqual({ generate_audio: true, off_peak: true });
        input.config.model = "like_lite_1";
        expect(buildLikeAICreateBody(input).kwargs).toEqual({ bgm: true, off_peak: true });
    });

    test("rejects unsupported masks and contradictory frame roles before submission", () => {
        expect(() => likeAIInput(request({ mask: {} }).input)).toThrow("蒙版");
        const input = likeAIInput(request({ referenceImages: [{ id: "last", url: "https://media.example/last.png" }], metadata: { videoEndFrameNodeId: "last" } }).input);
        expect(() => buildLikeAICreateBody(input)).toThrow("尾帧");
        input.metadata = { videoStartFrameNodeId: "missing" };
        expect(() => buildLikeAICreateBody(input)).toThrow("首帧");
    });

    test("parses terminal results strictly without disguising unknown status or business errors", () => {
        expect(parseLikeAIResponse({ code: 200, data: { status: "completed", result: { images: ["https://media.example/result.png"] } } }, "image").status).toBe("succeeded");
        expect(() => parseLikeAIResponse({ code: 500, data: {} }, "image")).toThrow();
        expect(() => parseLikeAIResponse({ code: 200, data: { status: "unknown" } }, "image")).toThrow("未知");
        expect(() => parseLikeAIResponse({ code: 200, data: { status: "completed", result: {} } }, "video")).toThrow("未返回");
        expect(() => parseLikeAIResponse({ code: 200, data: { status: "completed", result: { images: ["javascript:bad"] } } }, "image")).toThrow("HTTPS");
    });

    test("sends credentials only to the fixed same-origin proxy in headers", async () => {
        let observed: { url: string; init?: RequestInit } | undefined;
        const fakeFetch = (async (url: unknown, init?: RequestInit) => {
            observed = { url: String(url), init };
            return new Response(JSON.stringify({ code: 200, data: { models: [] } }), { headers: { "Content-Type": "application/json" } });
        }) as typeof fetch;
        await browserLikeAIRequest("/task/models", "test-api-key", {}, fakeFetch);
        expect(observed?.url).toBe("/api/qisitv/likeai/current/task/models");
        expect(observed?.url).not.toContain("test-api-key");
        expect(new Headers(observed?.init?.headers).get("X-API-Key")).toBe("test-api-key");
        expect(observed?.init?.credentials).toBe("omit");
        await expect(browserLikeAIRequest("https://evil.example", "test-api-key", {}, fakeFetch)).rejects.toThrow("路径");
    });
});

describe("browser persisted LikeAI lifecycle", () => {
    for (const invalidate of ["abort", "owner"] as const) {
        test(`a ${invalidate} during reference preparation prevents the paid submission`, async () => {
            const controller = new AbortController();
            let currentOwner = true;
            let started!: () => void;
            let release!: () => void;
            const waiting = new Promise<void>(resolve => { started = resolve; });
            const upload = new Promise<void>(resolve => { release = resolve; });
            const f = fixture({
                assertOwner: () => { if (!currentOwner) throw new DOMException("changed workspace", "AbortError"); },
                reference: async (ref, _kind, _key, _base, signal) => {
                    expect(signal).toBe(controller.signal);
                    started(); await upload;
                    return { ...ref, url: "https://media.example/reference.png" };
                },
            });
            const pending = f.service.create(request({ referenceImages: [{ dataUrl: "data:image/png;base64,AA==" }] }), controller.signal);
            await waiting;
            if (invalidate === "abort") controller.abort(); else currentOwner = false;
            release();
            await expect(pending).rejects.toMatchObject({ name: "AbortError" });
            expect(f.calls).toEqual([]);
            expect([...f.records.values()][0]?.task.errorCode).toBe("preparation_failed");
        });
    }

    test("abort while persisting the submission intent still prevents the paid request", async () => {
        const controller = new AbortController();
        const f = fixture({ stored: record => { if (record.task.stage === "submitting") controller.abort(); } });
        await expect(f.service.create(request(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
        expect(f.calls).toEqual([]);
        expect([...f.records.values()][0]?.task.errorCode).toBe("preparation_failed");
    });

    test("leaving the canvas after dispatch still records the final provider response once", async () => {
        const controller = new AbortController();
        const f = fixture({ request: async (_path, init) => {
            expect(init?.signal).not.toBe(controller.signal);
            controller.abort();
            expect(init?.signal?.aborted).toBe(false);
            return { code: 200, data: { task_id: "provider-final", status: "failed" } };
        } });
        await expect(f.service.create(request(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
        expect([...f.records.values()][0]?.task).toMatchObject({ providerRequestId: "provider-final", status: "failed", stage: "failed" });
        await f.reopen().create(request());
        expect(f.calls).toEqual(["/task/create_task"]);
    });

    test("a migrated project cannot submit or persist another browser task", async () => {
        let project = "";
        const f = fixture({ withProjectWriteLock: async (id) => { project = id; throw new Error("project is owned by engine"); } });
        await expect(f.service.create(request())).rejects.toThrow("owned by engine");
        expect(project).toBe("canvas-1");
        expect(f.calls).toEqual([]);
        expect(f.records.size).toBe(0);
    });
    test("the project directory lock is released while a provider request is pending", async () => {
        let inLock = false;
        const f = fixture({
            withProjectWriteLock: async (_id, work) => {
                expect(inLock).toBe(false); inLock = true;
                try { return await work(); } finally { inLock = false; }
            },
            request: async () => {
                expect(inLock).toBe(false);
                return { code: 200, data: { task_id: "accepted-once", status: "queued" } };
            },
        });
        expect((await f.service.create(request())).providerRequestId).toBe("accepted-once");
    });
    test("legacy receipts retain their own channel identity independently of engine provider config", async () => {
        const previousFlag = process.env.VITE_QISITV_BROWSER_ONLY;
        process.env.VITE_QISITV_BROWSER_ONLY = "1";
        try {
            for (const mode of ["image", "video", "text", "audio"] as const) {
                const model = mode === "video" ? "doubao_seedance_2_5" : `${mode}-model`;
                const channel = createModelChannel({
                    id: "my-likeai", name: "LikeAI", scope: "user", apiFormat: "likeai", baseUrl: "https://task.likeai.pro/task-api", apiKey: "test-api-key", models: [model],
                    modelProfiles: [{ model, capability: mode, protocol: `likeai-${mode}`, billingMode: "fixed_request", unitPriceMicrocredits: 0 }],
                });
                const config = { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, model), quality: "1080p", vquality: "720p", videoSeconds: "5", size: mode === "video" ? "adaptive" : "16:9", videoGenerateAudio: "true" };
                const taskOptions = { mode, prompt: "actual UI configuration", config, projectId: "canvas-real", metadata: { nodeId: "node-real", ...(mode === "video" ? { videoStartFrameNodeId: "ref-1" } : {}) }, clientOperationId: `real-${mode}`,
                    referenceImages: mode === "image" || mode === "video" ? [{ id: "ref-1", name: "ref.png", type: "image/png", dataUrl: "", storageKey: "resource:ref-1", width: 1024, height: 1024, bytes: 128 }] : [],
                };
                const prepared = await prepareBackendGenerationTask(taskOptions);
                expect(prepared.input?.config).toMatchObject({ channelId: channel.id, apiFormat: "likeai", interfaceType: `likeai-${mode}`, model, apiKey: "test-api-key" });
                // Browser receipts retain their own channel identity so refresh
                // can find the original provider credentials without an engine.
                const legacyRequest = (value: typeof prepared) => ({ ...value, input: { ...value.input, config: { ...value.input!.config, channelId: channel.id } } });
                const f = fixture();
                const accepted = await f.service.create(legacyRequest(prepared));
                expect(accepted.status).toBe("queued");
                expect(accepted.providerRequestId).toBe("provider-1");
                expect(accepted.clientContext?.nodeId).toBe("node-real");
                expect(f.calls).toEqual(["/task/create_task"]);
                expect(f.requests[0].method).toBe("POST");
                expect(f.requests[0].body).toMatchObject({ api_name: model, prompt: "actual UI configuration" });
                if (mode === "image") expect(f.requests[0].body).toMatchObject({ image_urls: ["https://media.example/reference.png"], resolution: "1080p", aspect_ratio: "16:9" });
                if (mode === "video") {
                    expect(f.requests[0].body).toMatchObject({ first_image_url: "https://media.example/reference.png", duration: 5, resolution: "720p", aspect_ratio: "adaptive", kwargs: { generate_audio: true } });
                    const invalid = await prepareBackendGenerationTask({ ...taskOptions, config: { ...config, size: "16:9" }, clientOperationId: "bad-first-frame" });
                    await expect(f.service.create(legacyRequest(invalid))).rejects.toThrow("adaptive");
                    expect(f.calls).toEqual(["/task/create_task"]);
                }
                expect(JSON.stringify([...f.records.values()])).not.toContain("test-api-key");

                delete process.env.VITE_QISITV_BROWSER_ONLY;
                expect(backendProviderConfig(config, mode)).toMatchObject({ channelId: "", apiFormat: "likeai", interfaceType: `likeai-${mode}` });
                process.env.VITE_QISITV_BROWSER_ONLY = "1";
            }
        } finally {
            if (previousFlag === undefined) delete process.env.VITE_QISITV_BROWSER_ONLY;
            else process.env.VITE_QISITV_BROWSER_ONLY = previousFlag;
        }
    });

    test("deduplicates concurrent submissions and never persists API keys or provider options", async () => {
        const f = fixture();
        const [a, b] = await Promise.all([f.service.create(request()), f.service.create(request())]);
        expect(a.id).toBe(b.id);
        expect(f.calls).toEqual(["/task/create_task"]);
        const saved = JSON.stringify([...f.records.values()]);
        expect(saved).not.toContain("test-api-key");
        expect(saved).not.toContain("must-not-persist");
        expect(saved).not.toContain("apiKey");
        expect(a.clientContext?.nodeId).toBe("node-1");
        expect(a.providerRequestId).toBe("provider-1");
    });

    test("resumes after refresh by querying the accepted ID and downloading locally", async () => {
        const f = fixture();
        const pending = await f.service.create(request());
        const completed = await f.reopen().query(pending.id);
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/provider-1", "download"]);
        expect(completed.status).toBe("succeeded");
        expect(JSON.parse(completed.resultJson!).video.storageKey).toBe("video:local:result");
        expect(completed.outputs).toEqual([{ outputIndex: 0, mediaType: "video", providerArtifactRef: "video:local:result" }]);
        await f.reopen().query(pending.id);
        expect(f.calls).toHaveLength(3);
    });

    test("a clean browser restores an accepted task and its operation from its project folder without creating another task", async () => {
        const saved = fixture();
        const accepted = await saved.service.create(request());
        const { directory, files } = receiptDirectory();
        const record = saved.records.get(accepted.id)!;
        record.remoteResult = { mode: "video", video: { url: "https://example.org/signed-url" } } as never;
        record.task.inputJson = '{"apiKey":"test-only-secret"}';
        await writeFolderTaskReceipt(directory, record);
        expect([...files.values()].join("")).not.toMatch(/signed-url|test-only-secret|apiKey/i);
        const fresh = fixture();
        await restoreBrowserTaskReceiptsFromFolder({ id: "canvas-1", nodes: [] } as unknown as CanvasProject, directory, fresh.store);
        expect((await fresh.service.find("operation-1", "canvas-1"))?.id).toBe(accepted.id);
        expect((await fresh.service.query(accepted.id, undefined, "recover")).stage).toBe("completed");
        expect((await fresh.service.create(request())).id).toBe(accepted.id);
        expect(fresh.calls).toEqual(["/task/query_task/provider-1", "download"]);
    });

    test("stale profiles cannot erase the provider ID, terminal state or independently acknowledged outputs", async () => {
        const f = fixture();
        const accepted = await f.service.create(request());
        const record = f.records.get(accepted.id)!;
        const { directory } = receiptDirectory();
        const project = { id: "canvas-1", nodes: [] } as unknown as CanvasProject;
        const fresh = fixture();
        const stale = structuredClone(record);
        delete stale.task.providerRequestId;
        stale.task.stage = "submitting";
        await writeFolderTaskReceipt(directory, stale);
        await restoreBrowserTaskReceiptsFromFolder(project, directory, fresh.store);
        await writeFolderTaskReceipt(directory, record);
        await restoreBrowserTaskReceiptsFromFolder(project, directory, fresh.store);
        expect(fresh.records.get(accepted.id)?.task.providerRequestId).toBe("provider-1");
        record.task.status = "succeeded";
        record.task.resultState = "PENDING_MATERIALIZATION";
        const outputs = [0, 1].map(outputIndex => ({ outputIndex, mediaType: "image" as const, providerArtifactRef: "image:local:" + outputIndex }));
        for (const index of [0, 1]) {
            record.task.outputs = outputs.map(item => item.outputIndex === index ? { ...item, materializedAssetId: "asset-" + index } : item);
            await writeFolderTaskReceipt(directory, record);
        }
        stale.task.updatedAt = "2099-01-01";
        await writeFolderTaskReceipt(directory, stale);
        const [saved] = await readFolderTaskReceipts(directory, project.id);
        expect(saved.task).toMatchObject({ providerRequestId: "provider-1", status: "succeeded", resultState: "READY" });
        expect(saved.task.outputs?.map(output => output.materializedAssetId)).toEqual(["asset-0", "asset-1"]);
        await restoreBrowserTaskReceiptsFromFolder(project, directory, fresh.store);
        expect(fresh.records.get(accepted.id)?.task.resultState).toBe("READY");
    });

    for (const result of [{}, { videos: [] }, { videos: "invalid" }, { videos: ["http://insecure.example/a"] },
        { videos: ["https://cdn.example/first", "https://cdn.example/second"] }]) {
        test(`completed with incomplete media is query-only across reload: ${JSON.stringify(result)}`, async () => {
            let repaired = false;
            const f = fixture({ request: async path => ({
                code: 200, data: { task_id: "original-id", status: path.includes("create_task") ? "queued" : "completed",
                    result: repaired ? { videos: ["https://cdn.example/file.mp4"] } : result },
            }) });
            const created = await f.service.create(request());
            const [paused] = await f.service.list(10);
            expect(paused).toMatchObject({ providerRequestId: "original-id", officialStatus: "completed", stage: "download_pending",
                status: "succeeded", resultState: "FAILED_RETRYABLE", outcome: { phase: "retrievable", regenerate: "blocked" } });
            expect(paused.error).toContain("取回原结果");
            const fresh = f.reopen();
            await fresh.list(10);
            expect((await fresh.create(request())).id).toBe(created.id);
            expect(f.calls).toEqual(["/task/create_task", "/task/query_task/original-id"]);
            repaired = true;
            const recovered = await fresh.query(created.id, undefined, "recover");
            expect(recovered.stage).toBe("completed");
            expect(recovered.errorCode).toBeUndefined();
            expect(f.calls).toEqual(["/task/create_task", "/task/query_task/original-id", "/task/query_task/original-id", "download"]);
        });
    }

    test("immediate completion with missing media retains the provider ID and safe failure detail excludes private fields", async () => {
        const f = fixture({ request: async path => ({ code: 200, data: { task_id: "original-id", status: path.includes("create_task") ? "completed" : "failed",
            error_message: "参考图比例不支持 https://files.invalid/?key=private-value", result: { videos: ["http://invalid"] } } }) });
        const task = await f.service.create(request());
        expect(task).toMatchObject({ providerRequestId: "original-id", stage: "download_pending", officialStatus: "completed" });
        const failed = await f.reopen().query(task.id, undefined, "recover");
        expect(failed.officialStatus).toBe("failed");
        expect(failed.error).toContain("参考图比例不支持");
        expect(JSON.stringify(f.records.get(task.id))).not.toContain("private-value");
        expect(f.calls.filter(v => v === "/task/create_task")).toHaveLength(1);
    });

    test("an unrecognised or mismatched receipt cannot overwrite the original, hang in a background loop or trigger another POST", async () => {
        let count = 0;
        const f = fixture({ request: async path => {
            if (path === "/task/create_task") return { code: 200, data: { task_id: "provider-1", status: "running" } };
            if (++count === 1) throw new Error("temporary response");
            if (count === 2) return { code: 200, data: { status: "unknown" } };
            if (count === 3) return { code: 200, data: { status: "completed", task_id: "different-id", result: { videos: ["https://media.example/wrong.mp4"] } } };
            return { code: 200, data: { status: "completed", task_id: "provider-1", result: { videos: ["https://media.example/result.mp4"] } } };
        } });
        const created = await f.service.create(request());
        for (let n = 0; n < 4; n++) await f.reopen().list(10);
        expect(f.records.get(created.id)?.task).toMatchObject({ stage: "query_paused", providerRequestId: "provider-1",
            outcome: { phase: "retrievable", regenerate: "blocked" } });
        expect(count).toBe(3);
        expect(f.calls).not.toContain("download");
        expect((await f.service.query(created.id, undefined, "recover")).stage).toBe("completed");
        expect(count).toBe(4);
        expect(f.calls.filter(v => v === "/task/create_task")).toHaveLength(1);
    });

    test("isolates corrupt receipts, restores healthy and legacy identities and leaves migration strict", async () => {
        const { directory, files } = receiptDirectory();
        files.set("broken.json", "{private-value");
        files.set("empty.json", "");
        const original = fixture();
        const created = await original.service.create(request());
        await writeFolderTaskReceipt(directory, original.records.get(created.id)!);
        const project = { id: "canvas-1", nodes: [{ id: "node-2", type: "video", metadata: { taskId: "browser-older", taskProviderRequestId: "older-id" } }] } as unknown as CanvasProject;
        const fresh = fixture();
        await expect(restoreBrowserTaskReceiptsFromFolder(project, directory, fresh.store)).rejects.toThrow(/broken\.json/);
        expect(fresh.records.get(created.id)?.task.providerRequestId).toBe("provider-1");
        expect(fresh.records.get("browser-older")?.task.providerRequestId).toBe("older-id");
        expect(files.get("broken.json")).toBe("{private-value");
        expect(fresh.calls).toHaveLength(0);
        await expect(readFolderTaskReceipts(directory, project.id)).rejects.toThrow();
    });

    test("an explicit provider failure ends retrieval and is not resubmitted on reopen", async () => {
        const f = fixture({ request: async (path) => ({ code: 200, data: { task_id: "provider-1", status: path === "/task/create_task" ? "queued" : "failed" } }) });
        const original = await f.service.create(request());
        const failed = await f.reopen().query(original.id);
        expect(failed.outcome).toEqual({ phase: "failed", regenerate: "confirm", reason: "provider_terminal_failure" });
        await f.reopen().query(original.id);
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/provider-1"]);
    });

    test("force-refresh preserves downloaded storage keys and materialization state", async () => {
        const f = fixture();
        const pending = await f.service.create(request());
        const completed = await f.service.query(pending.id);
        const stored = f.records.get(pending.id)!;
        stored.task.resultState = "READY";
        stored.task.outputs![0].materializedAssetId = "asset-1";
        const offline = await f.reopen().query(pending.id, undefined, "recover");
        expect(offline.resultJson).toBe(completed.resultJson);
        expect(f.calls).toHaveLength(3);
        const refreshed = await f.reopen().query(pending.id, undefined, "refresh");
        expect(refreshed.resultJson).toBe(completed.resultJson);
        expect(JSON.parse(refreshed.resultJson!).video.storageKey).toBe("video:local:result");
        expect(refreshed.resultState).toBe("READY");
        expect(refreshed.outputs![0].materializedAssetId).toBe("asset-1");
        expect(refreshed.stage).toBe("completed");
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/provider-1", "download", "/task/query_task/provider-1"]);
        expect(JSON.parse(f.records.get(pending.id)!.task.resultJson!).video.storageKey).toBe("video:local:result");
    });

    test("an uncertain submission remains deduplicated and is never retried on refresh", async () => {
        const f = fixture({ request: async () => { throw new TypeError("Network error with test-api-key"); } });
        const failed = await f.service.create(request());
        expect(failed.status).toBe("failed");
        expect(failed.errorCode).toBe("submission_uncertain");
        expect(failed.error).not.toContain("test-api-key");
        await f.reopen().create(request());
        await f.reopen().query(failed.id);
        expect(f.calls).toEqual(["/task/create_task"]);
    });

    test("acknowledges only matching local artifacts and keeps concurrent indexed outputs", async () => {
        const f = fixture();
        const accepted = await f.service.create(request());
        await f.service.query(accepted.id);
        const outputs = [0, 1].map((outputIndex) => ({ outputIndex, mediaType: "image" as const, providerArtifactRef: `image:local:${outputIndex}` }));
        f.records.get(accepted.id)!.task.outputs = structuredClone(outputs);
        const confirmed = outputs.map((item) => ({ ...item, materializedAssetId: `asset-${item.outputIndex}` }));
        const ack = (items: typeof confirmed) => f.service.confirmMaterializedOutputs(accepted.id, items);
        await expect(ack([confirmed[0], { ...confirmed[1], providerArtifactRef: "stale-key" }])).rejects.toThrow();
        expect((await f.service.query(accepted.id)).outputs).toEqual(outputs);
        const [first, second] = await Promise.all(confirmed.map((item) => ack([item])));
        expect(first.resultState).toBe("PENDING_MATERIALIZATION");
        expect(second.resultState).toBe("READY");
        expect((await f.reopen().query(accepted.id)).outputs).toEqual(confirmed);
        await expect(ack([{ ...confirmed[0], materializedAssetId: "different" }])).rejects.toThrow();
        expect((await ack(confirmed)).outputs).toEqual(confirmed);
        expect(f.calls).toHaveLength(3);
    });

    test("reuses stored blobs and repairs evicted originals just once during concurrent recovery", async () => {
        const f = fixture();
        const accepted = await f.service.create(request());
        await f.service.query(accepted.id);
        await f.service.ensureDownloaded(accepted.id);
        expect(f.calls).toHaveLength(3);
        f.evictArtifact();
        await f.service.confirmMaterializedOutputs(accepted.id, [{ outputIndex: 0, mediaType: "video", providerArtifactRef: "video:local:result", materializedAssetId: "asset-before-repair" }]);
        const recovered = await Promise.all([f.reopen().ensureDownloaded(accepted.id), f.service.ensureDownloaded(accepted.id)]);
        expect(recovered.map(task => task.stage)).toEqual(["completed", "completed"]);
        expect(recovered[0].resultState).toBe("READY");
        expect(recovered[0].outputs?.[0].materializedAssetId).toBe("asset-before-repair");
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/provider-1", "download", "download"]);
    });

    test("pauses observation of an original receipt during a secure transport outage and manually resumes only its original ID", async () => {
        const { directory } = receiptDirectory();
        let offline = true;
        const f = fixture({ request: async path => {
            if (path === "/task/create_task") return { code: 200, data: { task_id: "paid-original", status: "queued" } };
            expect(path).toBe("/task/query_task/paid-original");
            if (offline) throw new LikeAIRequestError(LIKEAI_SECURE_TRANSPORT_MESSAGE, true, LIKEAI_SECURE_TRANSPORT_PAUSED);
            return { code: 200, data: { task_id: "paid-original", status: "completed", result: { videos: ["https://media.example/result.mp4"] } } };
        } });
        const created = await f.service.create(request({ config: { channelId: "likeai", apiFormat: "likeai", interfaceType: "likeai-video", model: "example", baseUrl: OFFICIAL_LIKEAI_BASE_URL } }));
        const paused = await f.service.query(created.id);
        expect(paused.outcome?.phase).toBe("retrievable");
        expect(paused.providerRequestId).toBe("paid-original");
        await writeFolderTaskReceipt(directory, f.records.get(created.id)!);
        const [restored] = await readFolderTaskReceipts(directory, "canvas-1");
        expect(restored.task.errorCode).toBe(LIKEAI_SECURE_TRANSPORT_PAUSED);
        expect(restored.task.outcome?.regenerate).toBe("blocked");
        await f.reopen().list(20);
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/paid-original"]);
        offline = false;
        const recovered = await f.reopen().query(created.id, undefined, "recover");
        expect(recovered.status).toBe("succeeded");
        expect(recovered.errorCode).toBeUndefined();
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/paid-original", "/task/query_task/paid-original", "download"]);
    });

    test("does not make a paid request when persistence is unavailable", async () => {
        const f = fixture({ storeFails: true });
        await expect(f.service.create(request())).rejects.toThrow("storage unavailable");
        expect(f.calls).toEqual([]);
    });

    test("repairing a missing image preserves its sibling's previous canvas binding", async () => {
        const f = fixture({ request: async path => ({ code: 200, data: { task_id: "two-images",
            ...(path === "/task/create_task" ? { status: "queued" } : { status: "completed", result: { images: ["https://example.test/a.png", "https://example.test/b.png"] } }),
        } }) });
        const input = request({ mode: "image", config: { ...request().input!.config as Record<string, unknown>, interfaceType: "likeai-image", model: "image-model" } });
        const accepted = await f.service.create(input);
        const completed = await f.service.query(accepted.id);
        const [first, second] = completed.outputs!;
        await f.service.confirmMaterializedOutputs(accepted.id, [{ ...first, materializedAssetId: "kept-first" }]);
        f.evictArtifact();
        const repaired = await f.service.ensureDownloaded(accepted.id);
        expect(repaired.outputs?.[0].materializedAssetId).toBe("kept-first");
        const bound = await f.service.confirmMaterializedOutputs(accepted.id, [{ ...second, materializedAssetId: "new-second" }]);
        expect(bound.resultState).toBe("READY");
        expect(f.calls.filter(path => path === "/task/create_task")).toHaveLength(1);
    });

    test("stops local waiting without claiming provider cancellation or resubmitting", async () => {
        const f = fixture();
        const pending = await f.service.create(request());
        const cancelled = await f.service.cancel(pending.id);
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.providerCancelStatus).toBe("uncertain");
        expect(cancelled.error).toContain("计费");
        await f.reopen().query(pending.id);
        expect(f.calls).toEqual(["/task/create_task"]);
        const recovered = await f.reopen().query(pending.id, undefined, "recover");
        expect(recovered.status).toBe("succeeded");
        expect(f.calls.filter((path) => path === "/task/create_task")).toHaveLength(1);
    });

    test("pauses failed downloads across background reads and retrieves the original on request", async () => {
        const f = fixture({ downloadFails: true });
        const pending = await f.service.create(request());
        const failedDownload = await f.service.query(pending.id);
        expect(failedDownload.status).toBe("succeeded");
        expect(failedDownload.resultState).toBe("FAILED_RETRYABLE");
        expect(failedDownload.outcome).toMatchObject({ phase: "retrievable", regenerate: "blocked" });
        expect(failedDownload.previewUrl).toBe("https://media.example/result.mp4");
        f.allowDownloads();
        expect((await f.reopen().list(20, { projectId: "canvas-1", activeOnly: true })).map(task => task.id)).toEqual([pending.id]);
        expect(await f.reopen().list(20, { projectId: "other", activeOnly: true })).toEqual([]);
        await f.reopen().query(pending.id);
        expect(f.calls).toHaveLength(3);
        const recovered = await f.reopen().query(pending.id, undefined, "recover");
        expect(recovered.stage).toBe("completed");
        expect(recovered.outcome?.phase).not.toBe("retrievable");
        expect(await f.reopen().list(20, { activeOnly: true })).toEqual([]);
        expect(f.calls).toEqual(["/task/create_task", "/task/query_task/provider-1", "download", "/task/query_task/provider-1", "download"]);
    });

    test("removing visible history preserves the operation receipt against duplicate charges", async () => {
        const f = fixture();
        const pending = await f.service.create(request());
        await f.service.cancel(pending.id);
        await f.service.remove(pending.id);
        expect(await f.service.list(20)).toEqual([]);
        expect((await f.service.create(request())).id).toBe(pending.id);
        expect(f.calls).toEqual(["/task/create_task"]);
    });
});

describe("browser task discovery under load", () => {
    test("shows receipts immediately and only checks each recent or older active task once", async () => {
        let active = 0, peak = 0, receiving = 0, peakReceiving = 0, painted = false;
        const observed = new Set<string>();
        const f = fixture({
            request: async path => {
                if (path === "/task/create_task") return { code: 200, data: { task_id: "first", status: "queued" } };
                expect(painted).toBe(true);
                const id = path.split("/").at(-1)!;
                expect(observed.has(id)).toBe(false);
                observed.add(id);
                peak = Math.max(peak, ++active);
                await Bun.sleep(4);
                active--;
                return { code: 200, data: { task_id: id, status: "completed", result: { videos: ["https://media.example/result.mp4"] } } };
            },
            receive: async () => {
                peakReceiving = Math.max(peakReceiving, ++receiving);
                await Bun.sleep(2);
                receiving--;
            },
        });
        const task = await f.service.create(request());
        const seed = f.records.get(task.id)!;
        for (let i = 1; i < 26; i++) {
            const copy = structuredClone(seed);
            copy.task.id = `mock-${i}`;
            copy.task.providerRequestId = `id-${i}`;
            if (i > 21) {
                copy.task.updatedAt = "2026-10-01T00:00:00.000Z";
                copy.task.status = "failed";
                copy.task.stage = "failed";
                copy.task.officialStatus = "failed";
                copy.task.outcome = { phase: "failed", regenerate: "confirm", reason: "provider_terminal_failure" };
            }
            f.records.set(copy.task.id, copy);
        }
        const tasks = await f.service.list(22, { includeOlderActive: true, onSnapshot: snapshot => {
            expect(snapshot.length).toBe(26);
            expect(f.calls).toEqual(["/task/create_task"]);
            painted = true;
        } });
        expect(tasks.filter(row => row.stage === "completed")).toHaveLength(22);
        expect(tasks.filter(row => row.status === "failed")).toHaveLength(4);
        expect(observed.size).toBe(22);
        expect(peak).toBe(4);
        expect(peakReceiving).toBe(1);
        expect(f.requests.filter(entry => entry.method === "POST")).toHaveLength(1);
        expect((await f.service.list(30, { activeOnly: true }))).toEqual([]);
    });
});

describe("LikeAI browser artifact downloads", () => {
    const mp4 = new Uint8Array(32);
    mp4.set(new TextEncoder().encode("ftypisom"), 4);
    const options = { url: "https://media.example/result.mp4", providerId: "provider-1", kind: "video" as const, index: 0, apiKey: "test-api-key" };

    test("falls back from CDN CORS to authenticated artifact relay and detects octet-stream media", async () => {
        const requests: Array<{ url: string; headers: Headers }> = [];
        const fetchImpl = (async (url: unknown, init?: RequestInit) => {
            requests.push({ url: String(url), headers: new Headers(init?.headers) });
            if (String(url).startsWith("https:")) throw new TypeError("CORS");
            return new Response(mp4, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(mp4.length) } });
        }) as typeof fetch;
        const blob = await fetchBrowserLikeAIArtifact({ ...options, fetchImpl });
        expect(blob.type).toBe("video/mp4");
        expect(blob.size).toBe(32);
        expect(requests[0].headers.has("X-API-Key")).toBe(false);
        expect(requests[1].url).toBe("/api/qisitv/likeai/current/task/artifact/provider-1/video/0");
        expect(requests[1].headers.get("X-API-Key")).toBe("test-api-key");
    });

    test("uses a CORS-enabled CDN without sharing the API key or requesting the relay", async () => {
        let count = 0;
        const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
            count += 1;
            expect(new Headers(init?.headers).has("X-API-Key")).toBe(false);
            return new Response(mp4, { headers: { "Content-Type": "video/mp4" } });
        }) as typeof fetch;
        expect((await fetchBrowserLikeAIArtifact({ ...options, fetchImpl })).type).toBe("video/mp4");
        expect(count).toBe(1);
    });

    test("a timed-out direct attempt leaves a fresh relay deadline, while user cancellation stops both", async () => {
        const attempt = new AbortController();
        const original = AbortSignal.timeout;
        const signals: AbortSignal[] = [];
        let deadlines = 0;
        AbortSignal.timeout = () => ++deadlines === 1 ? attempt.signal : new AbortController().signal;
        try {
            const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
                signals.push(init!.signal!);
                if (signals.length === 1) { attempt.abort(); throw new DOMException("Timed out", "TimeoutError"); }
                expect(init!.signal!.aborted).toBe(false);
                return new Response(mp4);
            }) as typeof fetch;
            expect((await fetchBrowserLikeAIArtifact({ ...options, fetchImpl })).type).toBe("video/mp4");
            expect(signals).toHaveLength(2);
            const cancelled = new AbortController();
            let count = 0;
            const stopping = (async () => { count++; cancelled.abort(); throw new DOMException("Stopped", "AbortError"); }) as typeof fetch;
            await expect(fetchBrowserLikeAIArtifact({ ...options, signal: cancelled.signal, fetchImpl: stopping })).rejects.toMatchObject({ name: "AbortError" });
            expect(count).toBe(1);
        } finally { AbortSignal.timeout = original; }
    });

    test("rejects incomplete downloads and HTML disguised as a video", async () => {
        const incomplete = (async (url: unknown) => {
            if (String(url).startsWith("https:")) throw new TypeError("CORS");
            return new Response(mp4, { headers: { "Content-Type": "application/octet-stream", "Content-Length": "100" } });
        }) as typeof fetch;
        await expect(fetchBrowserLikeAIArtifact({ ...options, fetchImpl: incomplete })).rejects.toThrow("不完整");
        const html = (async () => new Response("<html>error</html>", { headers: { "Content-Type": "video/mp4" } })) as typeof fetch;
        await expect(fetchBrowserLikeAIArtifact({ ...options, fetchImpl: html })).rejects.toThrow("有效媒体");
    });

    test("reports relay limits without attempting another generation", async () => {
        const fetchImpl = (async (url: unknown) => {
            if (String(url).startsWith("https:")) throw new TypeError("CORS");
            return new Response("Too large", { status: 413 });
        }) as typeof fetch;
        await expect(fetchBrowserLikeAIArtifact({ ...options, fetchImpl })).rejects.toThrow("原结果链接");
    });
});
