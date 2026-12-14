import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

let browser: Browser, server: ReturnType<typeof Bun.serve>, scratch: string;
let phase = "running", reads = 0;
let historyEmpty = false;
let projectOnly = false;
const projectOutput = { kind: "project", resourceId: "project", fileName: "短片.zip" };
let taskHold = false, taskResolve: ((response: Response) => void) | null = null;
const queriedStatuses: string[] = [];
const mediaReads: { resource: string; token: string | null }[] = [];
beforeEach(() => { phase = "running"; reads = 0; historyEmpty = false; projectOnly = false; taskHold = false; taskResolve = null; mediaReads.length = 0; queriedStatuses.length = 0; });
beforeAll(async () => {
    scratch = mkdtempSync(tmpdir() + "/beeftv-output-");
    for (const [name, color] of [["first", "red"], ["second", "blue"]]) execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=64x48:r=24:d=0.5`, "-c:v", "libx264", "-pix_fmt", "yuv420p", scratch + "/" + name + ".mp4"]);
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/assistant-outputs-harness.tsx"], target: "browser", define: {
        "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"', "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"', "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"', "process.env.NODE_ENV": '"production"',
    }, plugins: [{ name: "source", setup(builder) { builder.onResolve({ filter: /^@\// }, args => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) })); } }] });
    if (!build.success) throw Error(build.logs.join("\n"));
    const js = await build.outputs.find(output => output.path.endsWith(".js"))!.text();
    const css = (await Promise.all(build.outputs.filter(output => output.path.endsWith(".css")).map(output => output.text()))).join("\n");
    const poster = execFileSync("ffmpeg", ["-v", "error", "-i", scratch + "/first.mp4", "-frames:v", "1", "-f", "mjpeg", "pipe:1"]);
    const ok = (data: unknown) => Response.json({ code: 0, data });
    server = Bun.serve({ port: 0, async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/harness.js") return new Response(js, { headers: { "content-type": "application/javascript" } });
        if (path === "/harness.css") return new Response(css, { headers: { "content-type": "text/css" } });
        if (path === "/") return new Response('<html><link rel="stylesheet" href="/harness.css"><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>', { headers: { "content-type": "text/html" } });
        if (path.endsWith("/assistant/status")) return ok({ available: true });
        if (path.endsWith("/assistant/ui-session")) return ok({ token: "synthetic-ui", expiresAt: new Date(Date.now() + 1800000).toISOString() });
        if (path.endsWith("/assistant/sessions")) return ok({ currentSessionId: "outputs-session", sessions: [] });
        if (path.endsWith("/assistant/history")) return ok({ sessionId: "outputs-session",
            plan: historyEmpty ? null : { goal: "短片交付", items: [{ id: "render", title: "合成", status: "done" }], done: 1, total: 1 },
            turns: historyEmpty ? [] : [{ turnId: "render-turn", userText: "合成短片", selectedNodeIds: [], reply: "成片已登记",
                toolCalls: [{ tool: "media.inspect", isError: false, mediaFacts: { mode: "frames", source: { resourceId: "second", startMs: 0, endMs: 500 }, durationMs: 500 } }],
                change: { revisionBefore: 1, revisionAfter: 2, createdNodeIds: ["film"], updatedNodeIds: [], createdEdgeIds: [] }, proposals: [], error: null, cancelled: false,
                outputs: projectOnly ? [projectOutput] : [{ taskId: "first", kind: "video", sourceRevision: 4 }, { taskId: "second", kind: "video", sourceRevision: 5 }, projectOutput] }],
        });
        if (path.endsWith("/assistant/turns") && request.method === "POST") { const body = await request.json().catch(() => ({})); return ok({ admitted: true, sessionId: "outputs-session", turnId: "stream-render", requestId: body.requestId, status: "settled", record: { type: "turn_end", turnId: "stream-render", sessionId: "outputs-session", reply: "完成", toolCalls: [], proposals: [], change: null, error: null, cancelled: false, outputs: [{ taskId: "second", kind: "video", sourceRevision: 6 }] } }); }
        if (path.startsWith("/api/tasks/")) {
            reads++; const id = path.split("/").at(-1)!;
            const status = id === "first" ? "succeeded" : phase;
            queriedStatuses.push(status);
            if (taskHold && id === "second") return new Promise<Response>(resolve => { taskResolve = resolve; });
            return ok({ id, type: "timeline_render", status, prompt: "", attempts: 0, createdAt: "fixture", updatedAt: "fixture", resultJson: status === "succeeded" ? JSON.stringify({ resourceId: id, video: { url: "https://must-not-fetch.invalid/wrong.mp4" } }) : undefined });
        }
        if (path.startsWith("/api/resources/") && path.endsWith("/asset/poster.jpg")) return new Response(poster, { headers: { "content-type": "image/jpeg" } });
        if (path.startsWith("/api/resources/") && path.endsWith("/file")) {
            const resource = path.split("/")[3]; mediaReads.push({ resource, token: request.headers.get("X-Desktop-Token") });
            if (request.headers.get("X-Desktop-Token") !== "synthetic-output-desktop") return new Response("forbidden", { status: 403 });
            if (resource === "project") return new Response("test editable project", { headers: { "content-type": "application/zip" } });
            const response = new Response(readFileSync(scratch + "/" + resource + ".mp4"), { headers: { "content-type": "video/mp4" } });
            return response;
        }
        return ok({});
    } });
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"].find(existsSync) });
});
afterAll(async () => { await browser?.close(); server?.stop(true); if (scratch) rmSync(scratch, { recursive: true, force: true }); });

test("real restored hook outputs poll queued/running to ready and play distinct authenticated resources", async () => {
    phase = "queued";
    const page = await browser.newPage({ viewport: { width: 760, height: 800 } }); await page.goto(server.url.href);
    await page.getByText("这是之前已完成的版本；后一次正在合成。").waitFor();
    expect(await page.getByRole("button", { name: "播放成片" }).count()).toBe(1);
    phase = "running";
    for (let i = 0; i < 40 && !queriedStatuses.includes("running"); i++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(queriedStatuses).toContain("running");
    phase = "succeeded";
    await page.getByText("最终成片", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "播放成片" }).count()).toBe(1);
    const more = page.getByRole("button", { name: "更多交付操作", exact: true });
    await more.click();
    await page.getByRole("menuitem", { name: /查看其他版本/ }).click();
    const outputs = page.getByRole("region", { name: "成片结果" });
    await page.waitForFunction(() => document.querySelectorAll<HTMLImageElement>(".canvas-assistant-film-poster").length === 2
        && [...document.querySelectorAll<HTMLImageElement>(".canvas-assistant-film-poster")].every(image => image.naturalWidth > 0));
    expect(await page.locator("video").count()).toBe(0);
    expect(mediaReads).toEqual([]);
    expect(await outputs.evaluate(node => node === node.parentElement?.lastElementChild && node.parentElement === node.parentElement?.parentElement?.lastElementChild)).toBe(true);
    expect(await page.getByText("短片.zip").count()).toBe(0);
    expect(await page.getByLabel("当前制作计划").count()).toBe(0);
    await page.getByRole("button", { name: "播放成片" }).nth(0).click();
    await page.waitForFunction(() => { const video = document.querySelector('video'); return video?.currentSrc.startsWith("blob:") && video.videoWidth === 64 && video.currentTime > 0; });
    const firstURL = await page.locator("video").evaluate((video: HTMLVideoElement) => video.currentSrc);
    await page.getByRole("button", { name: "播放成片" }).last().click();
    await page.waitForFunction(old => { const video = document.querySelector('video'); return video?.currentSrc.startsWith("blob:") && video.currentSrc !== old && video.videoWidth === 64 && video.currentTime > 0; }, firstURL);
    expect(mediaReads.map(item => item.resource)).toEqual(["first", "second"]);
    expect(mediaReads.every(item => item.token === "synthetic-output-desktop")).toBe(true);
    expect(reads).toBeGreaterThan(2);
    const downloaded = page.waitForEvent("download", { timeout: 4000 }).catch(async error => { throw Error(error.message + " UI=" + await page.locator("body").innerText() + " media=" + JSON.stringify(mediaReads)); });
    await page.getByRole("button", { name: "下载", exact: true }).nth(1).click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe("成片2.mp4");
    expect(createHash("sha256").update(readFileSync((await file.path())!)).digest("hex")).toBe(createHash("sha256").update(readFileSync(scratch + "/second.mp4")).digest("hex"));
    await page.reload();
    await page.getByText("最终成片", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "播放成片" }).count()).toBe(1);
    await page.close();
}, 15000);
test("a newly ready film keeps the current playback until the user selects the new film", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url.href);
        await page.getByText("正在合成", { exact: true }).waitFor();
        const outputs = page.getByRole("region", { name: "成片结果" });
        await outputs.getByRole("button", { name: "播放成片" }).click();
        const oldVideo = await outputs.locator("video").elementHandle();
        expect(oldVideo).not.toBeNull();
        await oldVideo!.evaluate(video => { video.loop = true; });
        await page.waitForFunction(video => video.currentTime > 0 && !video.paused, oldVideo!);

        phase = "succeeded";
        await outputs.getByText("最终成片", { exact: true }).waitFor();
        expect(await oldVideo!.evaluate(video => video.isConnected && !video.paused)).toBe(true);
        expect(mediaReads.map(item => item.resource)).toEqual(["first"]);

        await outputs.getByRole("button", { name: "播放成片" }).click();
        await page.waitForFunction(() => document.querySelector("video")?.currentTime! > 0);
        expect(await oldVideo!.evaluate(video => video.isConnected)).toBe(false);
        await outputs.getByRole("button", { name: "更多交付操作" }).click();
        await page.getByRole("menuitem", { name: /查看其他版本/ }).click();
        await outputs.getByRole("button", { name: "播放成片" }).waitFor();
        expect(await outputs.locator("video").count()).toBe(1);
        expect(mediaReads.map(item => item.resource)).toEqual(["first", "second"]);
    } finally { await page.close(); }
}, 15000);

test("later failed rendering preserves ready earlier version without claiming newest success", async () => {
    phase = "failed"; const page = await browser.newPage(); await page.goto(server.url.href);
    await page.getByText("合成未完成", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "播放成片" }).count()).toBe(1);
    expect(await page.getByText("这是之前已完成的版本；后一次合成未完成。").count()).toBe(1);
    expect(await page.getByText("已就绪", { exact: true }).count()).toBe(1);
    await page.close();
}, 15000);
test("initial loading and unread latest task do not falsely claim synthesis or latest failure", async () => {
    taskHold = true; phase = "succeeded";
    const page = await browser.newPage(); await page.goto(server.url.href);
    await page.getByText("正在读取合成状态", { exact: true }).waitFor();
    expect(await page.getByText("正在合成", { exact: true }).count()).toBe(0);
    for (let i = 0; i < 30 && !taskResolve; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(taskResolve).not.toBeNull(); taskResolve!(new Response("unavailable", { status: 403 }));
    await page.getByText("暂时无法读取合成状态", { exact: true }).waitFor();
    expect(await page.getByText("这是之前已完成的版本；后一次合成结果尚未确认。").count()).toBe(1);
    expect(await page.getByText("合成未完成", { exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "播放成片" }).count()).toBe(1);
    await page.close();
}, 15000);
test("real streamed turn_end retains trusted output task without waiting for history", async () => {
    historyEmpty = true; phase = "succeeded";
    const page = await browser.newPage(); await page.goto(server.url.href);
    await page.getByRole("button", { name: "发送合成要求" }).click();
    await page.getByRole("button", { name: "播放成片" }).waitFor();
    expect(await page.getByText("最终成片", { exact: true }).count()).toBe(1);
    await page.getByRole("button", { name: "播放成片" }).click();
    await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 64);
    expect(mediaReads.map(item => item.resource)).toEqual(["second"]);
    await page.close();
}, 15000);


test("narrow delivery keeps one player, opens details and downloads the editable project from the menu", async () => {
    phase = "succeeded";
    const page = await browser.newPage({ viewport: { width: 340, height: 680 } });
    try {
        await page.goto(server.url.href);
        await page.getByText("最终成片", { exact: true }).waitFor();
        expect(await page.getByLabel("媒体检查记录").count()).toBe(0);
        expect(await page.getByLabel("当前制作计划").count()).toBe(0);
        expect(await page.getByText(/新建 1 个节点/).count()).toBe(0);
        const more = page.getByRole("button", { name: "更多交付操作", exact: true });
        await more.click();
        await page.getByRole("menuitem", { name: "在画布上查看" }).waitFor({ timeout: 5000 });
        expect(await page.getByRole("menuitem", { name: "撤销这一轮" }).isVisible()).toBe(true);
        await page.getByRole("menuitem", { name: "本轮详情" }).click();
        const details = page.getByRole("region", { name: "本轮详情" });
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "本轮详情");
        await page.getByRole("menuitem", { name: "下载工程" }).waitFor({ state: "hidden", timeout: 3000 });
        expect(await details.getByLabel("媒体检查记录").isVisible()).toBe(true);
        expect(await details.getByLabel("当前制作计划").isVisible()).toBe(true);
        expect(await details.getByText(/新建 1 个节点/).isVisible()).toBe(true);
        await details.getByRole("button", { name: "收起" }).press("Enter");
        expect(await details.count()).toBe(0);
        expect(await more.evaluate(button => document.activeElement === button)).toBe(true);
        await more.click();
        const download = page.waitForEvent("download");
        await page.getByRole("menuitem", { name: "下载工程" }).click();
        expect((await download).suggestedFilename()).toBe("短片.zip");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await page.close(); }
}, 12000);

test("project-only delivery keeps the project download visible at the end of the reply", async () => {
    projectOnly = true;
    const page = await browser.newPage();
    try {
        await page.goto(server.url.href);
        const button = page.getByRole("button", { name: /下载工程/ });
        const download = page.waitForEvent("download");
        await button.click();
        expect((await download).suggestedFilename()).toBe("短片.zip");
        expect(await page.getByRole("region", { name: "成片结果" }).count()).toBe(0);
    } finally { await page.close(); }
}, 12000);
