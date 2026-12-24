import { expect, test } from "bun:test";
import { QISI_API_BASE_URL } from "@/lib/likeai-service";
import { fetchBrowserLikeAIArtifact, receiveVerifiedMedia } from "@/services/browser-media-delivery";

const mib = 1024 * 1024;
const providerId = "qv_" + "f".repeat(32);
const order = { kind: "video" as const, baseUrl: QISI_API_BASE_URL, url: "", providerId, index: 0, apiKey: "test-only" };
const header = new Uint8Array(32);
header.set(new TextEncoder().encode("ftypisom"), 4);

function streamedVideo(total: number, declared = total) {
    let remaining = total;
    const block = new Uint8Array(mib);
    return new Response(new ReadableStream({
        pull(controller) {
            if (!remaining) return controller.close();
            const part = block.subarray(0, Math.min(remaining, mib)).slice();
            if (remaining === total) part.set(header);
            remaining -= part.length;
            if (!remaining) part[part.length - 1] = 197;
            controller.enqueue(part);
        },
    }), { headers: { "Content-Length": String(declared), "Content-Type": "video/mp4" } });
}

test("a paid order over 128 MiB is received exactly once with no provider link or second submission", async () => {
    let requests = 0;
    const total = 129 * mib + 23;
    const blob = await fetchBrowserLikeAIArtifact({ ...order, fetchImpl: (async (url, init) => {
        requests++;
        expect(String(url)).toBe("/api-service/qisi/video/orders/" + providerId + "/video");
        expect(init?.method ?? "GET").toBe("GET");
        expect(init).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
        return streamedVideo(total);
    }) as typeof fetch });
    expect(requests).toBe(1);
    expect(blob.type).toBe("video/mp4");
    expect(blob.size).toBe(total);
    expect(new Uint8Array(await blob.slice(0, 32).arrayBuffer())).toEqual(header);
    expect(new Uint8Array(await blob.slice(-1).arrayBuffer())[0]).toBe(197);
}, 30000);

test("limits remain provider-specific and an undeclared oversized response is stopped midstream", async () => {
    const deliver = async () => {};
    await expect(receiveVerifiedMedia(streamedVideo(32, 129 * mib), "video", deliver)).rejects.toThrow("上限");
    await expect(receiveVerifiedMedia(streamedVideo(32, 512 * mib + 1), "video", deliver, { orderVideo: true })).rejects.toThrow("512 MB");
    await expect(receiveVerifiedMedia(streamedVideo(32, 512 * mib), "video", deliver, { orderVideo: true })).rejects.toThrow("不完整");
    const noLength = streamedVideo(128 * mib + 1);
    noLength.headers.delete("Content-Length");
    let chunks = 0;
    await expect(receiveVerifiedMedia(noLength, "video", async (part) => {
        chunks++;
        expect(part.size).toBeLessThanOrEqual(4 * mib);
    })).rejects.toThrow("上限");
    expect(chunks).toBe(32);
}, 30000);

test("a partial stream, invalid length, disguised MP4 or range response cannot be committed", async () => {
    for (const response of [
        streamedVideo(5 * mib, 7 * mib),
        streamedVideo(32, 16),
        new Response(header, { status: 206 }),
        new Response(header, { headers: { "Content-Range": "bytes 0-31/400" } }),
        new Response(header, { headers: { "Content-Length": "garbage" } }),
        new Response(header, { headers: { "Content-Length": "32", "X-Qisi-Video-Bytes": "33" } }),
        new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Uint8Array(40)])),
        new Response("<html>login required</html>"),
    ]) {
        await expect(fetchBrowserLikeAIArtifact({ ...order, fetchImpl: (async () => response) as typeof fetch })).rejects.toThrow();
    }
});

test("cancelling an in-progress transfer stops before the next write and releases the reader", async () => {
    const controller = new AbortController();
    const response = streamedVideo(9 * mib);
    const written: number[] = [];
    await expect(receiveVerifiedMedia(response, "video", async part => {
        written.push(part.size);
        controller.abort();
    }, { orderVideo: true, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(written).toEqual([4 * mib]);
    expect(response.body?.locked).toBe(false);
});

test("server responses and credentials are never echoed in order download errors", async () => {
    for (const status of [401, 403, 404, 410, 429, 502]) {
        const fetchImpl = (async () => new Response("private-provider-message", { status })) as typeof fetch;
        const error = await fetchBrowserLikeAIArtifact({ ...order, fetchImpl }).then(() => "", e => String(e));
        expect(error).toMatch(/订单|成片/);
        expect(error).not.toContain(order.apiKey);
        expect(error).not.toContain("private-provider-message");
    }
});
