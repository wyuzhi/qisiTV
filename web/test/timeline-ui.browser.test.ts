import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/timeline-ui-harness.tsx"], target: "browser",
        define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
        plugins: [{ name: "encoder-task-failure-boundaries", setup(build) {
            build.onResolve({ filter: /^(?:@\/lib\/timeline\/timeline-export|@\/services\/api\/(?:task-center|timeline-tasks)|file-saver)$/ }, () => ({ path: import.meta.dir + "/fixtures/timeline-ui-runtime.ts" }));
            // Resolve remaining source aliases explicitly on the CI-pinned Bun 1.3.9.
            build.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync(resolve(import.meta.dir, "../src", args.path.slice(2)), import.meta.dir) }));
        } }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const jsOut = build.outputs.find((item) => item.path.endsWith(".js")) ?? build.outputs[0];
    const cssOut = build.outputs.find((item) => item.path.endsWith(".css"));
    const script = await jsOut.text();
    const css = cssOut ? await cssOut.text() : "";
    // 夹具不加载 Tailwind：拖动用例需要片段按 style.left 真正绝对定位（否则片段只是竖直堆叠，
    // 指针一旦离开片段盒或 DOM 顺序翻转就会落到别的片段上），这里按需补上这几个工具类。
    const dragStyles = '<style>.relative{position:relative}.absolute{position:absolute}.top-1{top:.25rem}.top-0{top:0}.bottom-0{bottom:0}.left-0{left:0}.right-0{right:0}.w-2{width:.5rem}.opacity-0{opacity:0}.pointer-events-none{pointer-events:none}.h-\\[calc\\(100%-8px\\)\\]{height:calc(100% - 8px)}</style>';
    const mobileStyles = `${dragStyles}<link rel="stylesheet" href="/harness.css"><style>body{margin:0}.flex{display:flex}.inline-flex{display:inline-flex}.flex-col{flex-direction:column}.flex-wrap{flex-wrap:wrap}.flex-1{flex:1 1 0%}.shrink-0{flex-shrink:0}.items-center{align-items:center}.min-h-0{min-height:0}.min-h-44{min-height:11rem}.min-w-0{min-width:0}.w-24{width:6rem}.ml-auto{margin-left:auto}.overflow-hidden{overflow:hidden}.overflow-y-auto{overflow-y:auto}.overflow-auto{overflow:auto}.touch-none{touch-action:none}.select-none{user-select:none}.hidden{display:none}.invisible{visibility:hidden}</style>`;
    server = Bun.serve({ port: 0, fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/harness.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
        if (url.pathname === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
        const mode = url.searchParams.get("mode");
        const extraHead = mode === "canvas-layout" || mode === "canvas-mobile" || mode === "subtitle-theme" || mode === "canvas-empty-native" || mode === "timeline-plugins" || mode === "subtitle-sync" ? mobileStyles : mode === "canvas-drag" ? dragStyles : "";
        return new Response(`<!doctype html><meta charset="UTF-8">${extraHead}<div id="root"></div><script type="module" src="/harness.js"></script>`, { headers: { "Content-Type": "text/html" } });
    } });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path): path is string => Boolean(path && existsSync(path)));
    browser = process.env.BEEFTV_TEST_BROWSER === "webkit"
        ? await webkit.launch({ headless: true })
        : await chromium.launch({ executablePath, headless: true });
}, 60_000);
afterAll(async () => { await browser?.close(); server?.stop(true); });

const snapshot = (page: Page) => page.evaluate(() => (window as any).timelineFixture.receipt);

test("CanvasTimelineDialog 桌面端预览和轨道可交互，能定位播放头并分割片段", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
    try {
        await page.goto(`${server.url}?mode=canvas-layout`);
        const preview = page.getByRole("button", { name: "播放预览" });
        await preview.click({ trial: true, timeout: 3000 });
        const clip = page.locator('[data-timeline-clip-id="clip-first"]');
        await clip.click({ position: { x: 100, y: 15 }, timeout: 3000 });
        expect(await clip.getAttribute("data-selected")).toBe("true");
        await page.locator("[data-timeline-ruler]").click({ position: { x: 192, y: 12 } });
        await page.getByRole("button", { name: "分割", exact: true }).click();
        expect(await page.locator('[data-timeline-clip-kind="video"]').count()).toBe(3);
        await page.getByRole("button", { name: /^保\s*存$/ }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.saved.length === 1);
        const { saved } = await snapshot(page);
        const right = saved[0].clips.find((item: { sourceStartMs?: number }) => item.sourceStartMs === 2000);
        expect(right).toMatchObject({ startMs: 2000, durationMs: 2000, sourceDurationMs: 4000 });
    } finally {
        await page.close();
    }
}, 15_000);
const clipLefts = async (page: Page) => page.evaluate(() => {
    const lefts: Record<string, number> = {};
    document.querySelectorAll("[data-timeline-clip-id]").forEach((element) => {
        lefts[element.getAttribute("data-timeline-clip-id") || ""] = Number.parseInt((element as HTMLElement).style.left, 10);
    });
    return lefts;
});
// 一个手势内可给多个落点：片段只在最后一个落点定稿，中间落点必须被丢弃（见下面的连续拖动用例）。
// 按点取片段左起 20px，避开两侧各 8px 的裁剪把手，避免按下时落到裁剪而不是拖动。
async function dragClipThrough(page: Page, clipId: string, waypoints: number[]) {
    const target = page.locator(`[data-timeline-clip-id="${clipId}"]`);
    const initial = (await target.boundingBox())!;
    await page.mouse.move(initial.x + 20, initial.y + initial.height / 2);
    await page.mouse.down();
    // 选中片段会插入「片段编辑」面板并让轨道整体位移，因此按 down 之后的横坐标计算目标位置；
    // 指针已被片段捕获，纵向偏移不影响拖动。
    const box = (await target.boundingBox())!;
    expect(await target.getAttribute("data-selected")).toBe("true");
    const startX = box.x + 20;
    const y = box.y + box.height / 2;
    for (const deltaX of waypoints) await page.mouse.move(startX + deltaX, y, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(100);
}
const dragClip = (page: Page, clipId: string, deltaX: number) => dragClipThrough(page, clipId, [deltaX]);
async function clickTwice(page: Page, name: string) {
    await page.getByRole("button", { name, exact: true }).evaluate((button) => { (button as HTMLElement).click(); (button as HTMLElement).click(); });
}

test("canvas: audio sources survive the UI entry, duplicate clicks submit once, subtitle failure never saves", async () => {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    try {
        await page.goto(`${server.url}?mode=canvas`);
        await clickTwice(page, "生成新片段");
        await page.getByRole("button", { name: "取消导出", exact: true }).waitFor();
        const pending = await snapshot(page);
        expect(pending.local).toHaveLength(1);
        expect(pending.local[0].map((source: any) => source.nodeId)).toEqual(["video", "voice", "bgm"]);
        expect(pending.local[0].every((source: any) => source.url?.startsWith("data:"))).toBe(true);
        await page.evaluate(() => (window as any).timelineFixture.receipt.failLocal());
        await page.getByText("字幕烧录失败，未导出无字幕成片", { exact: true }).waitFor();
        expect((await snapshot(page)).downloads).toBe(0);
        expect((await snapshot(page)).created).toBe(0);
        expect(await page.getByText(/导出完成|已生成新视频片段/).count()).toBe(0);
    } finally { await page.close(); }
}, 15_000);

test("canvas: cancel and unmount abort work without downloading or creating a node", async () => {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    try {
        await page.goto(`${server.url}?mode=canvas`);
        await page.getByRole("button", { name: "导出成片", exact: true }).click();
        await page.getByRole("button", { name: "取消导出", exact: true }).click();
        await page.getByRole("button", { name: "取消导出", exact: true }).waitFor({ state: "hidden" });
        expect((await snapshot(page)).aborted).toBe(1);
        await page.getByRole("button", { name: "导出成片", exact: true }).click();
        await page.getByRole("button", { name: "取消导出", exact: true }).waitFor();
        await page.evaluate(() => (window as any).timelineFixture.unmount());
        const final = await snapshot(page);
        expect(final.aborted).toBe(2);
        expect(final.local).toHaveLength(2);
        expect(final.downloads).toBe(0);
        expect(final.created).toBe(0);
    } finally { await page.close(); }
}, 15_000);

test("CanvasTimelineDialog 首个片段右侧紧贴下一段时仍可拖动，相邻片段顺次让位", async () => {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    try {
        await page.goto(`${server.url}?mode=canvas-drag`);
        await page.locator('[data-timeline-clip-id="clip-first"]').waitFor();
        // 等弹窗动画与工具栏自适应测量结束，否则首帧布局位移会让按下位置落空
        await page.waitForTimeout(600);
        // 384px = 4000ms × 0.096 px/ms（默认缩放）
        expect(await clipLefts(page)).toEqual({ "clip-first": 0, "clip-second": 384 });
        await dragClip(page, "clip-first", 120);
        const moved = await clipLefts(page);
        expect(moved["clip-first"]).toBe(120);
        // 被压到的下一段顺次让位，保持首尾紧贴且不重叠
        expect(moved["clip-second"]).toBe(120 + 384);
        // 让位只处理碰撞，不自动回填空白：被推开的片段留在新位置
        await dragClip(page, "clip-first", -120);
        expect(await clipLefts(page)).toEqual({ "clip-first": 0, "clip-second": 120 + 384 });
        // 有空隙时向左拖动照常落位，重新紧贴前一段
        await dragClip(page, "clip-second", -120);
        expect(await clipLefts(page)).toEqual({ "clip-first": 0, "clip-second": 384 });
        // 左侧轻微碰撞未越过中心点时保持原位；继续向左拖过前一段中心点则插入到最前面
        await dragClip(page, "clip-second", -120);
        expect(await clipLefts(page)).toEqual({ "clip-first": 0, "clip-second": 384 });
        await dragClip(page, "clip-second", -280);
        expect(await clipLefts(page)).toEqual({ "clip-second": 0, "clip-first": 384 });
        // 换回原始顺序继续后续手势验证
        await dragClip(page, "clip-first", -280);
        expect(await clipLefts(page)).toEqual({ "clip-first": 0, "clip-second": 384 });
        // 连续拖动（同一手势里先拖到 1250ms 再拖回 0）：每帧都从快照重建，
        // 第一帧被推开的片段必须回到快照位置，不能残留在中间位置
        await dragClipThrough(page, "clip-first", [120, 0]);
        expect(await clipLefts(page)).toEqual({ "clip-first": 0, "clip-second": 384 });
        // 同一手势里先拖到 1000ms 再拖到 8000ms（越过被推开的片段）：最后一帧不再与快照里的
        // 第二段碰撞，被推开的片段必须回到 4000ms，不能停在第一帧的 5250ms 上造成重叠
        await dragClipThrough(page, "clip-first", [96, 768]);
        expect(await clipLefts(page)).toEqual({ "clip-first": 768, "clip-second": 384 });
    } finally { await page.close(); }
}, 30_000);

test("CanvasTimelineDialog 窄屏视口保持返回与底部按钮可见，标尺和片段回拖到 0 或中断后不卡死", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 660 } });
    try {
        await page.goto(`${server.url}?mode=canvas-mobile`);
        await page.locator('[data-timeline-clip-id="clip-first"]').waitFor();
        await page.waitForTimeout(400);

        const backButton = page.getByRole("button", { name: "返回", exact: true });
        const saveButton = page.getByRole("button", { name: /^保\s*存$/ });
        await backButton.waitFor();
        await saveButton.waitFor();
        const backBox = (await backButton.boundingBox())!;
        const saveBox = (await saveButton.boundingBox())!;
        expect(backBox.y).toBeGreaterThanOrEqual(0);
        expect(backBox.y + backBox.height).toBeLessThanOrEqual(660);
        expect(saveBox.y).toBeGreaterThanOrEqual(0);
        expect(saveBox.y + saveBox.height).toBeLessThanOrEqual(660);

        // 标尺拖动：先向右拖并触发 pointercancel，验证不会残留 scrubbing 状态，再向回拖到 0
        const ruler = page.locator("[data-timeline-ruler]");
        const rulerBox = (await ruler.boundingBox())!;
        await page.mouse.move(rulerBox.x + 120, rulerBox.y + 12);
        await page.mouse.down();
        expect(await ruler.getAttribute("data-scrubbing")).toBe("true");
        await ruler.dispatchEvent("pointercancel", { pointerId: 1, bubbles: true });
        await page.mouse.up();
        expect(await ruler.getAttribute("data-scrubbing")).toBeNull();

        const playheadReadout = page.locator("button[title='回到时间线起点']");
        const afterCancelTime = await playheadReadout.textContent();
        expect(afterCancelTime).not.toBe("00:00.0");
        // 未按下时移动鼠标不会继续篡改播放头
        await page.mouse.move(rulerBox.x + 180, rulerBox.y + 12);
        expect(await playheadReadout.textContent()).toBe(afterCancelTime);

        // 将轨道向右滚动后，在标尺可见区域向回拖到左缘并停留，可把滚动条与播放头一路拉回 00:00.0
        const scroller = page.locator(".timeline-editor-tracks [data-canvas-no-zoom]");
        await scroller.evaluate((el) => {
            el.scrollLeft = 240;
        });
        const scrollerBox = (await scroller.boundingBox())!;
        await page.mouse.move(scrollerBox.x + 120, rulerBox.y + 12);
        await page.mouse.down();
        await page.mouse.move(scrollerBox.x - 4, rulerBox.y + 12, { steps: 6 });
        await page.waitForTimeout(220);
        await page.mouse.up();
        expect(await playheadReadout.textContent()).toBe("00:00.0");
        expect(await scroller.evaluate((el) => el.scrollLeft)).toBe(0);

        // 片段向右拖开后再一路拖回最左侧越过 0，片段停在 0 且不卡死后续拖动
        await dragClip(page, "clip-first", 96);
        expect((await clipLefts(page))["clip-first"]).toBe(96);
        await dragClip(page, "clip-first", -240);
        expect((await clipLefts(page))["clip-first"]).toBe(0);

        // 点击头部返回按钮关闭时间线弹窗
        await backButton.click();
        await page.waitForFunction(() => document.querySelectorAll(".canvas-timeline-dialog").length === 0);
    } finally {
        await page.close();
    }
}, 30_000);

test("CanvasSubtitleDialog 跟随画布深浅主题切换，浅色下保持暗底字幕样例与可读文字", async () => {
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    try {
        await page.goto(`${server.url}?mode=subtitle-theme`);
        await page.waitForSelector(".canvas-subtitle-dialog .ant-modal-container");
        const readThemeState = () => page.evaluate(() => {
            const modal = document.querySelector(".canvas-subtitle-dialog")!;
            return {
                bg: getComputedStyle(modal.querySelector(".ant-modal-container")!).backgroundColor,
                paneBg: getComputedStyle(modal.querySelector(".media-editor-pane")!).backgroundColor,
                bodyColor: getComputedStyle(modal.querySelector(".media-editor-body")!).color,
                sampleBg: getComputedStyle(modal.querySelector(".subtitle-style-sample")!).backgroundColor,
                textareaBg: getComputedStyle(modal.querySelector("textarea")!).backgroundColor,
            };
        });
        await page.evaluate(() => (window as any).timelineFixture.setTheme("dark"));
        await page.waitForFunction(() => getComputedStyle(document.querySelector(".canvas-subtitle-dialog .ant-modal-container")!).backgroundColor === "rgb(16, 17, 18)");
        expect(await readThemeState()).toMatchObject({
            bg: "rgb(16, 17, 18)",
            paneBg: "rgb(25, 26, 28)",
            bodyColor: "rgb(236, 238, 239)",
            sampleBg: "rgb(16, 17, 18)",
        });

        await page.evaluate(() => (window as any).timelineFixture.setTheme("light"));
        await page.waitForFunction(() => {
            const modal = document.querySelector(".canvas-subtitle-dialog");
            if (!modal) return false;
            return getComputedStyle(modal.querySelector(".ant-modal-container")!).backgroundColor === "rgb(255, 255, 255)"
                && getComputedStyle(modal.querySelector("textarea")!).backgroundColor === "rgb(255, 255, 255)";
        });
        expect(await readThemeState()).toEqual({
            bg: "rgb(255, 255, 255)",
            paneBg: "rgb(246, 248, 251)",
            bodyColor: "rgb(17, 24, 39)",
            sampleBg: "rgb(16, 17, 18)",
            textareaBg: "rgb(255, 255, 255)",
        });
    } finally {
        await page.close();
    }
}, 20_000);

test("CanvasTimelineDialog 空画布直达：上传图文音、9:16 预设、音量淡入淡出、轨道静音隐藏、撤销重做与原生渲染直绑 resourceId", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
        await page.goto(`${server.url}?mode=canvas-empty-native`);
        await page.locator("[data-timeline-empty-state]").waitFor();
        await page.locator("[data-canvas-keyboard-scope]").waitFor();

        // 空画布入口：导出/生成新片段初始禁用，文件上传 accept 覆盖视频/音频/图片格式
        expect(await page.getByRole("button", { name: "导出成片", exact: true }).isDisabled()).toBe(true);
        expect(await page.getByRole("button", { name: "生成新片段", exact: true }).isDisabled()).toBe(true);
        const accept = await page.locator('input[type="file"]').getAttribute("accept");
        for (const ext of [".mp4", ".mov", ".m4a", ".flac", ".ogg", ".opus", ".png", ".jpg", ".jpeg", ".webp"]) {
            expect(accept).toContain(ext);
        }

        // 上传图片 + 音频 + 视频
        await page.locator('input[type="file"]').setInputFiles([
            { name: "poster.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
            { name: "bgm.m4a", mimeType: "audio/mp4", buffer: Buffer.from("fake-m4a") },
            { name: "shot.mp4", mimeType: "video/mp4", buffer: Buffer.from("fake-mp4") },
        ]);
        await page.locator('[data-timeline-clip-kind="image"]').waitFor();
        await page.locator('[data-timeline-clip-kind="audio"]').waitFor();
        await page.locator('[data-timeline-clip-kind="video"]').waitFor();
        expect(await page.locator("[data-timeline-empty-state]").count()).toBe(0);
        expect(await page.getByRole("button", { name: "生成新片段", exact: true }).isDisabled()).toBe(false);

        // 切换输出预设为 9:16 竖屏 (1080x1920)、24 fps、关闭烧录字幕
        await page.locator('[aria-label="输出画幅"]').click();
        await page.getByText("9:16 竖屏 (1080×1920)").click();
        await page.locator('[aria-label="输出帧率"]').click();
        await page.getByText("24 fps").click();
        await page.getByRole("switch", { name: "烧录字幕" }).click();

        // 选中音频片段并调整音量 150%、淡入 0.4s (400ms)、淡出 0.6s (600ms)
        await page.locator('[data-timeline-clip-kind="audio"]').click();
        const volumeInput = page.locator('input[aria-label="片段音量"]');
        await volumeInput.fill("150");
        await volumeInput.press("Enter");
        const fadeInInput = page.locator('input[aria-label="淡入时长"]');
        await fadeInInput.fill("0.4");
        await fadeInInput.press("Enter");
        const fadeOutInput = page.locator('input[aria-label="淡出时长"]');
        await fadeOutInput.fill("0.6");
        await fadeOutInput.press("Enter");

        // 选中图片片段并调整静帧时长为 5s (5000ms)
        await page.locator('[data-timeline-clip-kind="image"]').click();
        const durationInput = page.locator('input[aria-label="片段时长"]');
        await durationInput.fill("5");
        await durationInput.press("Enter");

        // 轨道静音与隐藏切换
        const audioMuteBtn = page.locator('[data-track-mute-toggle="audio-1"]');
        await audioMuteBtn.click();
        expect(await audioMuteBtn.getAttribute("aria-pressed")).toBe("true");
        const videoHideBtn = page.locator('[data-track-visibility-toggle="video-1"]');
        await videoHideBtn.click();
        expect(await videoHideBtn.getAttribute("aria-pressed")).toBe("true");
        expect(await page.locator('[data-timeline-track-row="video-1"]').getAttribute("data-track-hidden")).toBe("true");

        // 弹窗内局部撤销/重做（聚焦音量滑块时 Cmd/Ctrl+Z 仍应撤销隐藏轨道，工具栏重做与再次撤销）
        await page.locator('[data-timeline-clip-kind="audio"]').click();
        await page.locator('input[type="range"][aria-label="片段音量滑块"]').focus();
        const undoModifier = process.platform === "darwin" ? "Meta+z" : "Control+z";
        await page.keyboard.press(undoModifier);
        expect(await videoHideBtn.getAttribute("aria-pressed")).toBe("false");
        await page.getByRole("button", { name: "重做", exact: true }).click();
        expect(await videoHideBtn.getAttribute("aria-pressed")).toBe("true");
        await page.getByRole("button", { name: "撤销", exact: true }).click();
        expect(await videoHideBtn.getAttribute("aria-pressed")).toBe("false");

        // 点击「生成新片段」：优先走 Go 原生 runOwnedTimelineRender，透传 9:16/24fps/burnSubtitles=false，直绑 resourceId 不回退 wasm/Blob 上传
        await page.getByRole("button", { name: "生成新片段", exact: true }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.remote.length === 1);
        const submitted = await snapshot(page);
        expect(submitted.local).toHaveLength(0);
        expect(submitted.remote[0].projectId).toBe("canvas-empty-1");
        expect(submitted.remote[0].options).toEqual({ width: 1080, height: 1920, fps: 24, burnSubtitles: false });

        await page.evaluate(() => (window as any).timelineFixture.receipt.resolveRemote("res-rendered-9x16"));
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.createdResources.length === 1);
        const completed = await snapshot(page);
        expect(completed.created).toBe(0);
        expect(completed.createdResources[0]).toMatchObject({
            resourceId: "res-rendered-9x16",
            title: "成片-新片段",
            width: 1080,
            height: 1920,
        });

        // 保存并核对完整草稿字段
        await page.getByRole("button", { name: /^保\s*存$/ }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.saved.length === 1);
        const saved = (await snapshot(page)).saved[0];
        expect(saved.output).toMatchObject({ width: 1080, height: 1920, fps: 24, burnSubtitles: false });
        expect(saved.tracks.find((t: { id: string }) => t.id === "audio-1")?.muted).toBe(true);
        const audioClip = saved.clips.find((c: { kind: string }) => c.kind === "audio");
        expect(audioClip).toMatchObject({ volume: 1.5, fadeInMs: 400, fadeOutMs: 600 });
        const imageClip = saved.clips.find((c: { kind: string }) => c.kind === "image");
        expect(imageClip?.durationMs).toBe(5000);
        const videoClip = saved.clips.find((c: { kind: string }) => c.kind === "video");
        expect(videoClip?.startMs).toBe(5000);
    } finally {
        await page.close();
    }
}, 25_000);

test("已提交的原生渲染断线后显示任务编号，并保留单次执行", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(`${server.url}?mode=canvas-empty-native`);
        await page.locator('input[type="file"]').setInputFiles({
            name: "shot.mp4", mimeType: "video/mp4", buffer: Buffer.from("fixture"),
        });
        await page.getByRole("button", { name: "导出成片", exact: true }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.remote.length === 1);
        await page.evaluate(() => (window as any).timelineFixture.receipt.disconnectRemote());
        await page.getByRole("status").filter({ hasText: "render-fixture-1 已提交" }).waitFor();
        const final = await snapshot(page);
        expect(final.remote).toHaveLength(1);
        expect(final.local).toHaveLength(0);
        expect(final.downloads).toBe(0);
    } finally {
        await page.close();
    }
}, 15_000);

test("CanvasTimelineDialog 快捷键（Del 自动左移、Q/W 裁剪、Ctrl/Cmd+B 分割、方向键逐帧）、多选、自动字幕样式与剪辑工程入口", async () => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=canvas-layout`);
        await page.locator('[data-timeline-clip-id="clip-first"]').waitFor();
        await page.locator('[data-timeline-clip-id="clip-second"]').waitFor();

        // 1. 选中第一段按 Delete：自动左移把第二段吸到 0ms，再按 Undo 恢复
        await page.locator('[data-timeline-clip-id="clip-first"]').click({ position: { x: 80, y: 16 } });
        await page.keyboard.press("Delete");
        expect(await page.locator('[data-timeline-clip-id="clip-first"]').count()).toBe(0);
        const secondLeftAfterDelete = await page.locator('[data-timeline-clip-id="clip-second"]').evaluate((el) => parseInt(getComputedStyle(el).left, 10));
        expect(secondLeftAfterDelete).toBe(0);

        const mod = process.platform === "darwin" ? "Meta" : "Control";
        await page.keyboard.press(`${mod}+z`);
        await page.locator('[data-timeline-clip-id="clip-first"]').waitFor();
        expect(await page.locator('[data-timeline-clip-id="clip-second"]').count()).toBe(1);

        // 1.5 关闭自动左移后删除第一段留下空隙，点击「收紧空隙」应将第二段吸回 0ms 并弹成功提示
        await page.getByRole("button", { name: "自动左移开" }).click();
        await page.locator('[data-timeline-clip-id="clip-first"]').click({ position: { x: 80, y: 16 } });
        await page.keyboard.press("Delete");
        const secondLeftGapped = await page.locator('[data-timeline-clip-id="clip-second"]').evaluate((el) => parseInt(getComputedStyle(el).left, 10));
        expect(secondLeftGapped).toBeGreaterThan(300);
        await page.getByRole("button", { name: "收紧空隙" }).click();
        await page.locator("[data-timeline-inline-feedback='success']").getByText("已收紧轨道空隙", { exact: true }).waitFor();
        const secondLeftClosed = await page.locator('[data-timeline-clip-id="clip-second"]').evaluate((el) => parseInt(getComputedStyle(el).left, 10));
        expect(secondLeftClosed).toBe(0);
        await page.keyboard.press(`${mod}+z`); // 撤销收紧
        await page.keyboard.press(`${mod}+z`); // 撤销删除
        await page.getByRole("button", { name: "自动左移关" }).click(); // 恢复开启

        // 2. Shift+点击多选两段，底部显示多选提示栏
        await page.locator('[data-timeline-clip-id="clip-first"]').click({ position: { x: 80, y: 16 } });
        await page.locator('[data-timeline-clip-id="clip-second"]').click({ position: { x: 80, y: 16 }, modifiers: ["Shift"] });
        await page.getByText("已选中 2 个片段").waitFor();
        expect(await page.locator('[data-timeline-clip-id="clip-first"]').getAttribute("data-selected")).toBe("true");
        expect(await page.locator('[data-timeline-clip-id="clip-second"]').getAttribute("data-selected")).toBe("true");

        // 2.5 聚焦音量滑块时按左右方向键应调整音量而非被时间线逐帧快捷键劫持
        await page.locator('[data-timeline-clip-id="clip-first"]').click({ position: { x: 80, y: 16 } });
        const volumeSlider = page.locator('input[type="range"][aria-label="片段音量滑块"]');
        await volumeSlider.focus();
        const beforeVolume = await volumeSlider.inputValue();
        await page.keyboard.press("ArrowRight");
        expect(Number(await volumeSlider.inputValue())).toBeGreaterThan(Number(beforeVolume));
        await page.locator('[data-timeline-clip-id="clip-first"]').click({ position: { x: 80, y: 16 } });

        // 3. 移动播放头并用方向键微调，再用 Q/W 裁剪及 Ctrl/Cmd+B 分割
        await page.locator("[data-timeline-ruler]").click({ position: { x: 96, y: 12 } }); // ~1000ms
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("q");
        await page.locator("[data-timeline-ruler]").click({ position: { x: 144, y: 12 } }); // ~1500ms
        await page.keyboard.press(`${mod}+b`);
        expect(await page.locator('[data-timeline-clip-kind="video"]').count()).toBe(3);

        // 4. 手动添加一条字幕并核对自动字幕弹层、快捷键弹层、导出剪辑工程按钮
        await page.getByRole("button", { name: "添加字幕", exact: true }).first().click();
        await page.locator('[data-timeline-clip-kind="subtitle"]').waitFor();
        const subTextArea = page.locator('textarea[placeholder*="字幕文字"]');
        await subTextArea.fill("开场白字幕");
        await page.getByRole("button", { name: "自动字幕" }).click();
        await page.getByRole("radio", { name: /电影黄字/ }).click();
        await page.getByRole("button", { name: "查看快捷键" }).click();
        await page.getByText("向左裁剪（裁掉播放头左侧）").waitFor();
        expect(await page.getByRole("button", { name: "导出剪辑工程" }).isVisible()).toBe(true);

        // 5. 保存并核对 subtitleStyle 与手动字幕持久化
        await page.getByRole("button", { name: /^保\s*存$/ }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.saved.length === 1);
        const saved = (await snapshot(page)).saved[0];
        expect(saved.output?.subtitleStyle?.preset).toBe("cinema-yellow");
        expect(saved.clips.some((clip: { kind: string; text?: string }) => clip.kind === "subtitle" && clip.text === "开场白字幕")).toBe(true);
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);

test("CanvasTimelineDialog 开放 timeline.toolbar 与 timeline.export 挂点：加载官方零耦合字幕插件可批处理、撤销并导出 VTT", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=timeline-plugins`);
        await page.locator('[data-timeline-clip-kind="subtitle"]').first().waitFor();
        expect(await page.locator('[data-timeline-clip-kind="subtitle"]').count()).toBe(1);

        // 1. 点击插件注册的「字幕一键排版」按钮：长字幕拆成多段并去掉行尾句号
        const pluginBtn = page.locator('[data-timeline-plugin-action="beeftv-plugin-timeline-subtitle-tools:tidy-subtitles"]');
        await pluginBtn.waitFor();
        await pluginBtn.click();
        await page.waitForFunction(() => document.querySelectorAll('[data-timeline-clip-kind="subtitle"]').length >= 2);
        const splitCount = await page.locator('[data-timeline-clip-kind="subtitle"]').count();
        expect(splitCount).toBeGreaterThanOrEqual(2);

        // 2. Ctrl/Cmd+Z 应能完整撤销插件提交的改动，再按 Shift+Ctrl/Cmd+Z 重做
        const mod = process.platform === "darwin" ? "Meta" : "Control";
        await page.keyboard.press(`${mod}+z`);
        await page.waitForFunction(() => document.querySelectorAll('[data-timeline-clip-kind="subtitle"]').length === 1);
        await page.keyboard.press(`${mod}+Shift+z`);
        await page.waitForFunction(() => document.querySelectorAll('[data-timeline-clip-kind="subtitle"]').length >= 2);

        // 3. 点击「导出剪辑工程」弹出包含内置 FCPXML 与插件扩展项的菜单，点击导出 WebVTT
        await page.locator('[data-timeline-export-menu="true"]').click();
        await page.getByText("FCPXML 剪辑工程包 (.zip)").waitFor();
        await page.getByText("导出 WebVTT 字幕 (.vtt)").click();
        await page.waitForFunction(() => ((window as any).timelineFixture.pluginExportedFiles || []).length === 1);
        const exported = await page.evaluate(() => (window as any).timelineFixture.pluginExportedFiles[0]);
        expect(exported.fileName).toBe("首个素材.vtt");
        expect(exported.text).toContain("WEBVTT");
        expect(exported.text).toContain("00:00:00.000 -->");
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);

test("CanvasTimelineDialog 属性栏可调整片段倍速与入场转场，轨道徽标同步并持久化到保存结果", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=canvas-layout`);
        await page.locator('[data-timeline-clip-id="clip-second"]').waitFor();
        // 1. 选中首段：确认「叠化」禁用，可设为「黑场过渡」
        await page.locator('[data-timeline-clip-id="clip-first"]').click({ position: { x: 80, y: 15 } });
        const transitionSelect = page.locator('[aria-label="入场转场"]').locator("xpath=ancestor::div[contains(@class,'ant-select')][1]");
        await transitionSelect.click();
        const crossfadeOpt = page.locator(".ant-select-item-option").filter({ hasText: "叠化" });
        expect(await crossfadeOpt.getAttribute("aria-disabled")).toBe("true");
        await page.locator(".ant-select-item-option").filter({ hasText: "黑场过渡" }).click();
        await page.locator('[data-timeline-clip-id="clip-first"] [data-timeline-clip-transition="dip_to_black"]').waitFor();

        // 2. 选中相邻第二段：改为 2x 倍速 + 叠化转场，核对时长按源区间折半并显示双徽标
        await page.locator('[data-timeline-clip-id="clip-second"]').click({ position: { x: 80, y: 15 } });
        const speedSelect = page.locator('[aria-label="片段倍速"]').locator("xpath=ancestor::div[contains(@class,'ant-select')][1]");
        await speedSelect.click();
        await page.locator(".ant-select-item-option").filter({ hasText: /^2x$/ }).click();
        await page.locator('[data-timeline-clip-id="clip-second"] [data-timeline-clip-speed]').waitFor();
        expect(await page.locator('[data-timeline-clip-id="clip-second"] [data-timeline-clip-speed]').textContent()).toBe("2x");

        await transitionSelect.click();
        await page.locator(".ant-select-item-option:not(.ant-select-item-option-disabled)").filter({ hasText: "叠化" }).click();
        await page.locator('[data-timeline-clip-id="clip-second"] [data-timeline-clip-transition="crossfade"]').waitFor();

        // 3. 保存并验证 speed 与 transitionIn 持久化
        await page.getByRole("button", { name: /^保\s*存$/ }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.saved.length === 1);
        const saved = (await snapshot(page)).saved[0];
        const first = saved.clips.find((c: { id: string }) => c.id === "clip-first");
        const second = saved.clips.find((c: { id: string }) => c.id === "clip-second");
        expect(first.transitionIn).toEqual({ type: "dip_to_black", durationMs: 500 });
        expect(second.speed).toBe(2);
        expect(second.durationMs).toBe(2000);
        expect(second.transitionIn).toEqual({ type: "crossfade", durationMs: 500 });
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);

test("CanvasTimelineDialog 修改字幕结束时间按删除键不立即回填为开始时间，离焦后才校验合法性", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=subtitle-sync`);
        // 字幕在 5.00s -> 12.00s
        const subClip = page.locator('[data-timeline-clip-kind="subtitle"]').first();
        await subClip.waitFor();
        await subClip.click();

        const startInput = page.locator('input[aria-label="字幕起点"]');
        const endInput = page.locator('input[aria-label="字幕终点"]');
        await endInput.waitFor();

        const mod = process.platform === "darwin" ? "Meta" : "Control";
        // 1. 逐字按 Backspace 把结束时间 12.00 删到 "1"（< 开始时间 5.00）或清空时，不得被立即回填为 5.10
        await endInput.click();
        await endInput.press("End");
        await endInput.press("Backspace"); // 12.0
        await endInput.press("Backspace"); // 12.
        await endInput.press("Backspace"); // 12
        await endInput.press("Backspace"); // 1 (< 5.00!)
        expect(await endInput.inputValue()).toBe("1");
        await endInput.press("Backspace"); // ""
        expect(await endInput.inputValue()).toBe("");
        // 继续键入 "15.5"，离焦后提交 15.50
        await endInput.type("15.5");
        await endInput.blur();
        expect(await endInput.inputValue()).toBe("15.50");

        // 2. 输入小于开始时间的值 "2"，键入期间保留 "2"，离焦后才夹紧到 5.10
        await endInput.click();
        await endInput.press(`${mod}+a`);
        await endInput.press("Backspace");
        await endInput.type("2");
        expect(await endInput.inputValue()).toBe("2");
        await endInput.blur();
        expect(await endInput.inputValue()).toBe("5.10");

        // 3. 开始时间同样允许清空后再输入，不立即回填 0.00
        await startInput.click();
        await startInput.press(`${mod}+a`);
        await startInput.press("Backspace");
        expect(await startInput.inputValue()).toBe("");
        await startInput.type("3.5");
        await startInput.blur();
        expect(await startInput.inputValue()).toBe("3.50");
        // 锚定原终点 5.10，时长变为 1.60s
        expect(await endInput.inputValue()).toBe("5.10");

        // 4. 在未离焦的情况下直接按 Enter 提交，或按 Escape 撤销编辑
        await endInput.click();
        await endInput.press(`${mod}+a`);
        await endInput.type("9.25");
        await endInput.press("Enter");
        expect(await endInput.inputValue()).toBe("9.25");

        await endInput.press(`${mod}+a`);
        await endInput.type("1");
        expect(await endInput.inputValue()).toBe("1");
        await endInput.press("Escape");
        expect(await endInput.inputValue()).toBe("9.25");

        // 5. 未离焦直接点选其他轨道片段时，已键入的合法终点值也能提交而不丢失
        await endInput.click();
        await endInput.press(`${mod}+a`);
        await endInput.type("11.4");
        await page.locator('[data-timeline-clip-id="clip-sync-v1"]').click();
        await subClip.click();
        expect(await endInput.inputValue()).toBe("11.40");
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);

test("CanvasSubtitleDialog 修改字幕结束毫秒时按删除键不立即回填，离焦后才校验合法性", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=subtitle-theme`);
        const startInput = page.locator('input[aria-label="第 1 条开始时间（毫秒）"]');
        const endInput = page.locator('input[aria-label="第 1 条结束时间（毫秒）"]');
        await endInput.waitFor();

        const mod = process.platform === "darwin" ? "Meta" : "Control";
        // 先把开始时间设为 1000ms，结束时间原本为 2000ms
        await startInput.click();
        await startInput.press(`${mod}+a`);
        await startInput.type("1000");
        await startInput.blur();
        expect(await startInput.inputValue()).toBe("1000");

        // 逐字删除结束时间 2000 -> "20"（< 1000）-> ""，期间不得自动回填
        await endInput.click();
        await endInput.press("End");
        await endInput.press("Backspace");
        await endInput.press("Backspace");
        expect(await endInput.inputValue()).toBe("20");
        await endInput.press("Backspace");
        await endInput.press("Backspace");
        expect(await endInput.inputValue()).toBe("");
        await endInput.type("500");
        expect(await endInput.inputValue()).toBe("500");
        // 离焦后夹紧到 startMs + 100ms = 1100
        await endInput.blur();
        expect(await endInput.inputValue()).toBe("1100");
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);

test("CanvasTimelineDialog 保存手动字幕、已改字幕与字幕样式后同步回画布对应视频节点", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=subtitle-sync`);
        const firstSub = page.locator('[data-timeline-clip-kind="subtitle"]').first();
        await firstSub.waitFor();

        // 1. 修改已有字幕文字
        await firstSub.click();
        const subTextArea = page.locator('textarea[placeholder*="字幕文字"]');
        await subTextArea.fill("修改后的台词");

        // 2. 在 0s 位置新增一条手动字幕并切为「电影黄字」样式
        await page.locator("button[title='回到时间线起点']").click();
        await page.getByRole("button", { name: "添加字幕", exact: true }).first().click();
        await subTextArea.fill("新增手动字幕");
        await page.getByRole("button", { name: "自动字幕" }).click();
        await page.getByRole("radio", { name: /电影黄字/ }).click();

        // 3. 保存并验证对应视频节点收到完整字幕条目与样式
        await page.getByRole("button", { name: /^保\s*存$/ }).click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.saved.length === 1);
        const receipt = await snapshot(page);
        expect(receipt.savedSubtitles).toHaveLength(1);
        expect(receipt.savedSubtitles[0].nodeId).toBe("sync-video-1");
        expect(receipt.savedSubtitles[0].entries).toEqual([
            { index: 1, startMs: 0, endMs: 3000, text: "新增手动字幕" },
            { index: 2, startMs: 5000, endMs: 12000, text: "修改后的台词" },
        ]);
        expect(receipt.savedSubtitles[0].style).toMatchObject({ preset: "cinema-yellow" });
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);

test("CanvasTimelineDialog 字幕时间未离焦时直接点击保存（模拟 WKWebView 不触发 blur）仍提交并持久化最新时间", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(`${server.url}?mode=subtitle-sync`);
        const subClip = page.locator('[data-timeline-clip-kind="subtitle"]').first();
        await subClip.waitFor();
        await subClip.click();

        const endInput = page.locator('input[aria-label="字幕终点"]');
        await endInput.waitFor();
        const mod = process.platform === "darwin" ? "Meta" : "Control";
        await endInput.click();
        await endInput.press(`${mod}+a`);
        await endInput.type("14.25");
        expect(await endInput.inputValue()).toBe("14.25");

        // 模拟 macOS WKWebView：在保存按钮上拦截 pointerdown/mousedown 的默认焦点转移（使输入框不触发 blur），
        // 仅依赖 capture-phase pointerdown 先于 click 提交时间草稿。
        const saveBtn = page.getByRole("button", { name: /^保\s*存$/ });
        await saveBtn.evaluate((el) => {
            el.addEventListener("pointerdown", (event) => event.preventDefault());
            el.addEventListener("mousedown", (event) => event.preventDefault());
        });
        await saveBtn.click();
        await page.waitForFunction(() => (window as any).timelineFixture.receipt.saved.length === 1);
        const receipt = await snapshot(page);
        expect(receipt.savedSubtitles).toHaveLength(1);
        expect(receipt.savedSubtitles[0].entries).toEqual([
            { index: 1, startMs: 5000, endMs: 14250, text: "原有字幕台词" },
        ]);
        const savedSub = receipt.saved[0].clips.find((c: { kind: string }) => c.kind === "subtitle");
        expect(savedSub).toMatchObject({ startMs: 5000, durationMs: 9250 });
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 25_000);
