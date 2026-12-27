import { afterEach, expect, test } from "bun:test";
import { OFFICIAL_LIKEAI_BASE_URL, QISI_API_BASE_URL } from "@/lib/likeai-service";
import { browserLikeAIRequest, fetchBrowserLikeAIModels } from "@/services/browser-likeai-client";

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;
const catalog = () => Response.json({ code: 200, data: { models: [{ api_name: "doubao_seedream_4_5", type: "image" }] } });

afterEach(() => {
    globalThis.fetch = realFetch;
    AbortSignal.timeout = realTimeout;
});

test("only browser qisi API catalog reads get the longer cold-start window", async () => {
    const timeouts: number[] = [];
    AbortSignal.timeout = (ms) => { timeouts.push(ms); return new AbortController().signal; };
    const paths: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        paths.push(String(input));
        expect(init?.method ?? "GET").toBe("GET");
        expect(init?.body).toBeUndefined();
        expect(init?.cache).toBe("no-store");
        expect(init?.credentials).toBe("omit");
        expect(init?.redirect).toBe("error");
        return catalog();
    }) as typeof fetch;
    for (const address of [QISI_API_BASE_URL + "/", OFFICIAL_LIKEAI_BASE_URL]) {
        expect((await fetchBrowserLikeAIModels("fixture", address)).models).toEqual(["doubao_seedream_4_5"]);
    }
    expect(paths).toEqual(["/api-service/likeai/task/models", "/api/qisitv/likeai/current/task/models"]);
    expect(timeouts).toEqual([150_000, 30_000]);
});

test("qisi API catalog handles timeout during decoding, late data and explicit cancellation separately", async () => {
    const deadline = new AbortController();
    AbortSignal.timeout = () => deadline.signal;
    const stop = new AbortController();
    const timedOut = new DOMException("expired", "TimeoutError");
    let calls = 0;
    globalThis.fetch = (async () => {
        const response = catalog();
        const cancel = ++calls === 1;
        const json = response.json.bind(response);
        response.json = async () => {
            if (cancel) stop.abort();
            else deadline.abort(timedOut);
            return json();
        };
        return response;
    }) as typeof fetch;
    await expect(fetchBrowserLikeAIModels("fixture", QISI_API_BASE_URL, stop.signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(fetchBrowserLikeAIModels("fixture", QISI_API_BASE_URL)).rejects.toThrow(/150 秒/);
    expect(calls).toBe(2);
});

test("catalog honors Retry-After hints without repeating the query or showing gateway content", async () => {
    let calls = 0;
    for (const [status, value, message] of [
        [429, "37", /37 秒/],
        [503, "180", /180 秒/],
        [429, new Date(Date.now() + 25_000).toUTCString(), /2[0-5] 秒/],
        [429, "untrusted-limit", /限流.*稍后/],
        [429, "1e40", /限流.*稍后/],
        [502, "", /稍后/],
        [403, "", /权限/],
        [401, "", /API Key/],
    ] as const) {
        globalThis.fetch = (async () => {
            calls++;
            return new Response("untrusted response", { status, headers: { "Retry-After": value } });
        }) as typeof fetch;
        const error = await fetchBrowserLikeAIModels("test-catalog-credential", QISI_API_BASE_URL).catch((err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(message);
        expect((error as Error).message).not.toMatch(/untrusted|test-catalog-credential|Infinity|NaN/);
    }
    expect(calls).toBe(8);
});

test("gateway HTML, payload and connection errors never enter catalog notifications", async () => {
    for (const run of [
        () => new Response("<html>opaque-value</html>"),
        () => Response.json({ code: 500, message: "opaque-value" }),
        () => Response.json({ code: 200, data: "opaque-value" }),
        () => { throw new TypeError("opaque-value"); },
    ]) {
        globalThis.fetch = (async () => run()) as typeof fetch;
        const error = await fetchBrowserLikeAIModels("fixture", QISI_API_BASE_URL).catch((err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("qisi API");
        expect((error as Error).message).not.toMatch(/opaque-value|fixture|LikeAI/);
    }
});

test("retry hint handling does not change paid create responses", async () => {
    let submissions = 0;
    const submit = (async () => {
        submissions++;
        return new Response("", { status: 503, headers: { "Retry-After": "30" } });
    }) as typeof fetch;
    await expect(browserLikeAIRequest("/task/create_task", "fixture", { method: "POST" }, submit, QISI_API_BASE_URL))
        .rejects.toMatchObject({ rejected: false, message: "qisi API 请求失败（HTTP 503）" });
    expect(submissions).toBe(1);
});
