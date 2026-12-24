import { afterEach, expect, test } from "bun:test";
import { unzipSync } from "fflate";

import { batchDownloadMediaItems } from "@/lib/canvas/canvas-batch-download";
import { type BrowserOutput, openBrowserOutput } from "@/services/browser-file-output";
import { downloadMediaArchive } from "@/services/browser-media-archive";
import { readBrowserMediaBlob } from "@/services/desktop-media-save";

const originalWindow = globalThis.window;
const initialFetch = globalThis.fetch;
const engine = process.env.VITE_QISITV_ENGINE;
afterEach(() => {
    Object.assign(globalThis, { window: originalWindow, fetch: initialFetch });
    if (engine === undefined) delete process.env.VITE_QISITV_ENGINE;
    else process.env.VITE_QISITV_ENGINE = engine;
});

const items = ["../../镜头.PNG", "..\\镜头.png", "失效.png", "内容为空.png"].map((fileName) => ({ fileName, valid: true }));
function target(streaming = true) {
    const parts: Blob[] = [];
    const calls = { aborted: 0, finished: 0 };
    const output: BrowserOutput = {
        streaming,
        async abort() { calls.aborted++; },
        async write(blob) { parts.push(blob); },
        async finish() { calls.finished++; return "saved"; },
    };
    return { output, calls, parts };
}
test("streams a single ZIP with safe, unique names and exact bytes, listing missing files separately", async () => {
    const { calls, output, parts } = target();
    const video = new Uint8Array(1024 * 1024 * 2 + 1).fill(197);
    const source = [new Blob([video]), new Blob(["second"]), undefined, new Blob([])];
    const result = await downloadMediaArchive(items, async () => output, async () => {
        const blob = source.shift();
        if (!blob) throw new Error("sensitive-url");
        return blob;
    });
    expect(result).toMatchObject({ downloaded: 2, failed: 2, archive: "saved" });
    expect(result.failures?.map((entry) => entry.fileName)).toEqual(["失效.png", "内容为空.png"]);
    expect(JSON.stringify(result)).not.toContain("sensitive-url");
    expect(calls).toEqual({ aborted: 0, finished: 1 });
    expect(Math.max(...parts.map((p) => p.size))).toBeLessThanOrEqual(1024 * 1024);
    const zip = unzipSync(new Uint8Array(await new Blob(parts).arrayBuffer()));
    expect(Object.keys(zip)).toEqual(["镜头.png", "镜头 (1).png"]);
    expect(zip["镜头.png"]).toEqual(video);
    expect(new TextDecoder().decode(zip["镜头 (1).png"])).toEqual("second");
});

test("a cancelled picker cannot fall back to another download or read the media", async () => {
    let calls = 0;
    Object.assign(globalThis, { window: { showSaveFilePicker: async () => { throw new DOMException("user", "AbortError"); } } });
    const result = await downloadMediaArchive(items, openBrowserOutput, async () => { calls++; return new Blob(["test"]); });
    expect(result).toEqual({ downloaded: 0, failed: 0, cancelled: true });
    expect(calls).toBe(0);
});

test("a write permission failure after choosing a path does not save elsewhere", async () => {
    Object.assign(globalThis, { window: { showSaveFilePicker: async () => ({
        createWritable: async () => { throw new DOMException("denied", "SecurityError"); },
    }) } });
    await expect(openBrowserOutput("qisi.zip", "application/zip", "ZIP")).rejects.toThrow("文件权限");
});

test("browsers without a file picker get one download with the correct file type", async () => {
    const downloads: Blob[] = [];
    const result = await downloadMediaArchive(items, async (name, type, title) => openBrowserOutput(name, type, title, (file) => {
        expect(name.endsWith(".zip")).toBe(true);
        downloads.push(file);
    }), async () => new Blob(["x"]));
    expect(downloads).toHaveLength(1);
    expect(downloads[0].type).toBe("application/zip");
    expect(result).toEqual({ downloaded: 4, failed: 0, archive: "download-started" });
});

test("no empty or partially written archives after read, size, disk or close errors", async () => {
    const empty = target();
    const result = await downloadMediaArchive(items, async () => empty.output, async () => new Blob([]));
    expect(result.failed).toBe(items.length);
    expect(empty.calls).toEqual({ aborted: 1, finished: 0 });
    for (const streaming of [true, false]) {
        const { output, calls } = target(streaming);
        const big = { size: (streaming ? 4001 : 513) * 1024 * 1024 } as Blob;
        await expect(downloadMediaArchive(items, async () => output, async () => big)).rejects.toThrow("分批");
        expect(calls).toEqual({ aborted: 1, finished: 0 });
    }
    for (const method of ["write", "finish"] as const) {
        const { output, calls } = target();
        output[method] = async () => { throw new Error("disk"); };
        await expect(downloadMediaArchive(items, async () => output, async () => new Blob(["data"]))).rejects.toThrow("剩余空间");
        expect(calls).toEqual({ aborted: 1, finished: 0 });
    }
});

test("rejects partial content, expired error pages, and untrusted resource links", async () => {
    let calls = 0;
    for (const response of [
        new Response("<html>", { headers: { "Content-Type": "text/html" } }),
        new Response("{}", { headers: { "Content-Type": "application/json" } }),
        new Response("partial", { status: 206 }),
        new Response(),
    ]) {
        globalThis.fetch = (async () => { calls++; return response; }) as typeof fetch;
        await expect(readBrowserMediaBlob({ browserUrl: "https://cdn.example.com/test" })).rejects.toThrow();
    }
    await expect(readBrowserMediaBlob({ browserUrl: "http://localhost:3000/o" })).rejects.toThrow();
    expect(calls).toBe(4);
});

test("the browser workspace routes multiple selected items to one picker", async () => {
    process.env.VITE_QISITV_ENGINE = "1";
    const { output, calls, parts } = target();
    let pickers = 0;
    Object.assign(globalThis, { window: { location: { protocol: "https:" }, showSaveFilePicker: async () => {
        pickers++;
        return { createWritable: async () => ({ ...output, close: output.finish }) };
    } } });
    const result = await batchDownloadMediaItems(items.slice(0, 2).map(({ fileName }) => ({ fileName, content: "data:image/png;base64,YQ==" })));
    expect(result).toMatchObject({ downloaded: 2, archive: "saved" });
    expect(pickers).toBe(1);
    expect(calls.finished).toBe(1);
    expect(parts.length).toBeGreaterThan(1);
});
