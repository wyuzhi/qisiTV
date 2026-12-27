import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let dir: string;
let failReplacement = false;
const reads = new Set<string>();
const unexpected: string[] = [];

beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "qisitv-video-pair-"));
    for (const [id, color, seconds] of [
        ["a", "red", 1],
        ["b", "blue", 6],
        ["c", "green", 3],
    ]) {
        const result = Bun.spawnSync(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${color}:s=192x108:r=24:d=${seconds}`, "-c:v", "libvpx", "-threads", "1", "-pix_fmt", "yuv420p", join(dir, id + ".webm")]);
        if (result.exitCode) throw new Error(result.stderr.toString());
    }
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/canvas-video-comparison-harness.tsx"],
        target: "browser",
        define: {
            "import.meta.env": JSON.stringify({ PROD: true, DEV: false, MODE: "production", VITE_QISITV_BROWSER_ONLY: "1", VITE_CANVAS_BACKEND_URL: "" }),
            "process.env.NODE_ENV": '"production"',
        },
        plugins: [
            {
                name: "comparison",
                setup(builder) {
                    builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
                    builder.onLoad({ filter: /\.(css|svg|png|jpe?g|gif|webp|woff2?)$/ }, () => ({ contents: "export default ''", loader: "js" }));
                },
            },
        ],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = await build.outputs.find((entry) => entry.path.endsWith(".js"))!.text();
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const path = new URL(req.url).pathname;
            if (req.method !== "GET") unexpected.push(req.method + " " + path);
            if (path === "/") return new Response('<!doctype html><div id="root"></div><script type="module" src="/test.js"></script>', { headers: { "Content-Type": "text/html" } });
            if (path === "/test.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
            if (path === "/favicon.ico") return new Response(null, { status: 204 });
            if (/^\/[abc]\.webm$/.test(path)) {
                reads.add(path);
                if (path === "/c.webm" && failReplacement) return new Response("invalid", { headers: { "Cache-Control": "no-store" } });
                return new Response(Bun.file(join(dir, path.slice(1))), { headers: { "Content-Type": "video/webm", "Cache-Control": "no-store" } });
            }
            unexpected.push(path);
            return new Response(null, { status: 404 });
        },
    });
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
    if (dir) rmSync(dir, { recursive: true, force: true });
});

test("版本列表按需读取两条视频。标星、切换、失败重读和关闭时保持双侧一致", async () => {
    const page = await browser.newPage({ acceptDownloads: false });
    page.setDefaultTimeout(7000);
    page.on("pageerror", (error) => unexpected.push(error.message));
    page.on("download", () => unexpected.push("download"));
    await page.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === server.url.origin) return route.continue();
        unexpected.push("external request");
        return route.abort();
    });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const tracks = page.locator("[data-video-comparison] video");
    const state = () =>
        tracks.evaluateAll((videos) =>
            videos.map((node) => {
                const video = node as HTMLVideoElement;
                return [video.duration, video.paused, video.muted, video.currentTime];
            }),
        );
    const loaded = () =>
        page.waitForFunction(() => document.querySelectorAll("[data-video-comparison] video").length === 2 && Array.from(document.querySelectorAll<HTMLVideoElement>("[data-video-comparison] video")).every((video) => video.readyState >= 2));
    try {
        await page.goto(server.url.toString());
        expect(unexpected).toEqual([]);
        await button("同步对比视频").waitFor();
        expect(await tracks.count()).toBe(0);
        expect(reads.size).toBe(0);
        await button("同步对比视频").click();
        await loaded();
        expect([...reads].sort()).toEqual(["/a.webm", "/b.webm"]);
        expect(await state()).toEqual([
            [6, true, true, 0],
            [1, true, true, 0],
        ]);
        await button("前进 0.1 秒").click();
        expect((await state()).map((video) => video[3])).toEqual([0.1, 0.1]);
        await button("同步播放").click();
        await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLVideoElement>("[data-video-comparison] video")).some((video) => video.ended));
        await button("将视频 B 设为主版本").click();
        await button("视频 B 是主版本").waitFor();
        const running = await state();
        expect(running[0].slice(0, 2)).toEqual([6, false]);
        expect(running[1]).toEqual([1, true, true, 1]);
        const first = await tracks.first().elementHandle();
        failReplacement = true;
        await page.getByRole("combobox", { name: "选择视频 B" }).selectOption("c");
        await button("重新读取 B").waitFor();
        expect(await first!.evaluate((item) => !item.isConnected && (item as HTMLVideoElement).paused)).toBe(true);
        expect(await button("同步播放").isDisabled()).toBe(true);
        failReplacement = false;
        await button("重新读取 B").click();
        await loaded();
        expect(await state()).toEqual([
            [6, true, true, 0],
            [3, true, true, 0],
        ]);
        await page.getByRole("slider", { name: "同步播放进度" }).press("End");
        await button("重播").waitFor();
        await tracks.evaluateAll((nodes) => {
            const pair = nodes as HTMLVideoElement[];
            for (const video of pair) {
                const play = video.play.bind(video);
                video.play = () => {
                    video.dataset.start = pair.some((v) => v.seeking) ? "seeking" : "ready";
                    return play();
                };
            }
        });
        await button("重播").click();
        await button("暂停").waitFor();
        await page.waitForFunction(() => {
            const videos = document.querySelectorAll<HTMLVideoElement>("[data-video-comparison] video");
            return videos.length === 2 && Array.from(videos).every((v) => !v.paused && v.currentTime > 0.1 && v.currentTime < 2);
        });
        expect(await tracks.evaluateAll((nodes) => nodes.map((v) => v.getAttribute("data-start")))).toEqual(["ready", "ready"]);
        const last = await tracks.last().elementHandle();
        await page.keyboard.press("Escape");
        await tracks.first().waitFor({ state: "detached" });
        expect(await last!.evaluate((item) => !item.isConnected && (item as HTMLVideoElement).paused)).toBe(true);
        expect(unexpected).toEqual([]);
    } finally {
        await page.close();
    }
}, 30_000);
