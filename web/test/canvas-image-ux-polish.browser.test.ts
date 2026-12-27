import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const protectedFileRequests: string[] = [];

function createTestPngBuffer(colorA: [number, number, number], colorB: [number, number, number]) {
    // 2x2 valid RGBA PNG? Even better, render a crisp gradient SVG served as image/svg+xml so preview cards look realistic.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
        <defs>
            <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="rgb(${colorA.join(",")})"/>
                <stop offset="100%" stop-color="rgb(${colorB.join(",")})"/>
            </linearGradient>
        </defs>
        <rect width="400" height="300" fill="url(#bg)"/>
        <circle cx="200" cy="118" r="52" fill="#f3d4b8"/>
        <path d="M126 260 C134 195 266 195 274 260 Z" fill="#314158"/>
        <circle cx="184" cy="112" r="5" fill="#1f2937"/>
        <circle cx="216" cy="112" r="5" fill="#1f2937"/>
        <path d="M186 136 Q200 148 214 136" fill="none" stroke="#8b5e3c" stroke-width="4" stroke-linecap="round"/>
    </svg>`;
    return Buffer.from(svg, "utf8");
}

function loadBuiltTailwindCss() {
    const distStatic = resolve(import.meta.dir, "../dist/static");
    if (!existsSync(distStatic)) return "";
    // 只加载真实画布页加载的主样式与项目样式，避免引入 Excalidraw 等第三方未分层 CSS。
    const cssFiles = readdirSync(distStatic)
        .filter((name) => name.endsWith(".css") && (name.startsWith("web-") || name.startsWith("project-")))
        .sort((left, right) => (left.startsWith("web-") ? -1 : right.startsWith("web-") ? 1 : left.localeCompare(right)));
    return cssFiles.map((name) => readFileSync(resolve(distStatic, name), "utf8")).join("\n");
}

beforeAll(async () => {
    const entry = resolve(import.meta.dir, "fixtures/canvas-image-ux-polish-harness.tsx");
    const build = await Bun.build({
        entrypoints: [entry],
        target: "browser",
        define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
        plugins: [
            {
                name: "alias-resolve",
                setup(builder) {
                    builder.onResolve({ filter: /^@\// }, (args) => ({
                        path: Bun.resolveSync(resolve(import.meta.dir, "../src", args.path.slice(2)), import.meta.dir),
                    }));
                },
            },
        ],
    });
    if (!build.success) throw new Error(build.logs.map((item) => item.message).join("\n"));
    const jsAsset = build.outputs.find((item) => item.path.endsWith(".js")) ?? build.outputs[0];
    const script = await jsAsset.text();
    const cssAsset = build.outputs.find((item) => item.path.endsWith(".css"));
    const extraCss = cssAsset ? await cssAsset.text() : "";
    const distCss = loadBuiltTailwindCss();
    const portraitA = createTestPngBuffer([48, 76, 122], [18, 28, 46]);
    const portraitB = createTestPngBuffer([126, 72, 46], [42, 22, 18]);

    server = Bun.serve({
        port: 0,
        fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === "/harness.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
            if (url.pathname === "/harness.css") return new Response(`${distCss}\n${extraCss}`, { headers: { "Content-Type": "text/css" } });
            if (url.pathname.endsWith("/file")) {
                protectedFileRequests.push(url.pathname);
                return new Response("Unauthorized", { status: 401 });
            }
            if (url.pathname.includes("/asset/preview-")) {
                const body = url.pathname.includes("res-portrait-2") ? portraitB : portraitA;
                return new Response(body, { headers: { "Content-Type": "image/svg+xml" } });
            }
            return new Response(
                `<!doctype html><meta charset="UTF-8"><link rel="stylesheet" href="/harness.css"><div id="root"></div><script type="module" src="/harness.js"></script>`,
                { headers: { "Content-Type": "text/html" } },
            );
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
        (candidate): candidate is string => Boolean(candidate && existsSync(candidate)),
    );
    browser = await chromium.launch({ executablePath, headless: true });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

async function maybeShot(page: import("playwright").Page, name: string, locator?: import("playwright").Locator) {
    const dir = process.env.UI_QA_SCREENSHOT_DIR;
    if (!dir) return;
    await page.waitForTimeout(300);
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${name}.png`);
    if (locator) await locator.screenshot({ path });
    else await page.screenshot({ path, fullPage: true });
}

test("an upload retry opens the picker on the first click without starting canvas selection or drag", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(`${server.url}?view=upload-retry`);
        const node = page.getByTestId("upload-node");
        const retry = node.getByRole("button", { name: "重新选择文件" });
        for (const activate of [() => retry.click(), () => retry.press("Enter")]) {
            const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 5000 }), activate()]);
            await chooser.setFiles([]);
            expect(await node.getAttribute("data-mouse-down")).toBeNull();
            expect(await node.getAttribute("data-pointer-down")).toBeNull();
        }
    } finally {
        await page.close();
    }
}, 15_000);

test("image toolbar separates 基础编辑 (裁切/标注/调色), fixes light-mode upscale icon, and desktop nodes resolve previews without 401", async () => {
    protectedFileRequests.length = 0;
    const page = await browser.newPage({ viewport: { width: 1100, height: 840 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack || error.message));
    try {
        await page.goto(`${server.url}?view=toolbar&theme=light`);
        if (pageErrors.length) throw new Error(`Page errors: ${pageErrors.join("\n")}`);
        await page.getByRole("button", { name: "基础编辑" }).waitFor({ timeout: 8000 });

        // Upscale toolbar SVG must inherit currentColor rather than hardcoded #fff
        const stroke = await page.locator('button[aria-label="画质提升"] svg').getAttribute("stroke");
        expect(stroke).toBe("currentColor");

        // Open 基础编辑 menu and verify 裁切 / 标注 / 调色
        await page.getByRole("button", { name: "基础编辑" }).click();
        await page.getByRole("menuitem", { name: "裁切" }).waitFor();
        await page.getByRole("menuitem", { name: "标注" }).waitFor();
        await page.getByRole("menuitem", { name: "调色" }).waitFor();
        await maybeShot(page, "toolbar-basic-edit-light", page.getByTestId("toolbar-stage"));

        await page.getByRole("menuitem", { name: "调色" }).click();
        const events = await page.evaluate(() => (window as unknown as { __uxEvents: Array<{ type: string }> }).__uxEvents);
        expect(events.some((event) => event.type === "colorGrade")).toBe(true);

        // Open 图片工具 menu and verify 裁切 / 标注 are no longer duplicated inside it
        await page.getByRole("button", { name: "图片工具" }).click();
        const toolsMenu = page.locator(".ant-dropdown", { has: page.getByRole("menuitem", { name: "智能抠图" }) });
        await toolsMenu.getByRole("menuitem", { name: "智能抠图" }).waitFor();
        expect(await toolsMenu.getByRole("menuitem", { name: "裁切" }).count()).toBe(0);
        expect(await toolsMenu.getByRole("menuitem", { name: "标注" }).count()).toBe(0);
        await maybeShot(page, "toolbar-image-tools-light", page.getByTestId("toolbar-stage"));
        const resize = toolsMenu.getByRole("menuitem", { name: "调整尺寸" });
        expect(await resize.count()).toBe(1);
        await resize.click();
        expect(await page.evaluate(() => (window as unknown as { __uxEvents: { type: string }[] }).__uxEvents.at(-1)?.type)).toBe("upscale");

        // Dark mode toolbar screenshot
        await page.goto(`${server.url}?view=toolbar&theme=dark`);
        await page.getByRole("button", { name: "基础编辑" }).click();
        await page.getByRole("menuitem", { name: "调色" }).waitFor();
        await maybeShot(page, "toolbar-basic-edit-dark", page.getByTestId("toolbar-stage"));

        // Desktop-safe ColorGradeNode & CompareNode must resolve preview-1024.jpg without 401
        await page.goto(`${server.url}?view=nodes&theme=dark`);
        await page.waitForFunction(() => {
            const imgs = Array.from(document.querySelectorAll('[data-testid="desktop-nodes-stage"] img')) as HTMLImageElement[];
            return imgs.length === 3 && imgs.every((img) => img.complete && img.naturalWidth > 0);
        });
        await maybeShot(page, "desktop-nodes-dark", page.getByTestId("desktop-nodes-stage"));
        expect(protectedFileRequests).toEqual([]);
    } finally {
        await page.close();
    }
}, 45_000);

test("a project image with only a storage key still offers local resize once", async () => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 840 } });
    try {
        await page.goto(`${server.url}?view=toolbar&theme=dark&storage=only`);
        await page.getByRole("button", { name: "图片工具" }).click({ timeout: 8000 });
        const resize = page.getByRole("menuitem", { name: "调整尺寸" });
        await resize.waitFor({ timeout: 5000 });
        expect(await resize.count()).toBe(1);
        await resize.click();
        const events = await page.evaluate(() => (window as unknown as { __uxEvents: { type: string }[] }).__uxEvents);
        expect(events.filter(event => event.type === "upscale").length).toBe(1);
    } finally {
        await page.close();
    }
}, 20_000);

test("Option A lighting panel resolves desktop preview, drags directly without back-hemisphere inversion, and submits prompt", async () => {
    protectedFileRequests.length = 0;
    const page = await browser.newPage({ viewport: { width: 800, height: 680 } });
    try {
        await page.goto(`${server.url}?view=lighting&theme=dark`);
        const img = page.locator('[data-lighting-pad="true"] img');
        await img.waitFor();
        await page.waitForFunction(() => {
            const el = document.querySelector('[data-lighting-pad="true"] img') as HTMLImageElement | null;
            return Boolean(el && el.complete && el.naturalWidth > 0 && el.getAttribute("src")?.includes("preview-512.jpg"));
        });
        expect(protectedFileRequests).toEqual([]);

        const pad = page.locator('[data-lighting-pad="true"]');
        const box = (await pad.boundingBox())!;

        // Click right side in 正面主光 -> handle moves right of center (left% > 65%)
        await page.mouse.click(box.x + box.width * 0.85, box.y + box.height * 0.3);
        const frontRightLeft = await page.locator('[data-lighting-handle="true"]').evaluate((el) => parseFloat((el as HTMLElement).style.left));
        expect(frontRightLeft).toBeGreaterThan(70);

        // Switch to 背面逆光 and click left side -> handle moves LEFT of center (left% < 35%), never inverted!
        await page.getByRole("button", { name: "背面逆光" }).click();
        await page.mouse.click(box.x + box.width * 0.18, box.y + box.height * 0.35);
        const backLeftPos = await page.locator('[data-lighting-handle="true"]').evaluate((el) => parseFloat((el as HTMLElement).style.left));
        expect(backLeftPos).toBeLessThan(30);

        // Pick warm color + toggle rim light + pick mood preset
        await page.getByRole("button", { name: "光色：暖钨丝" }).click();
        await page.getByRole("button", { name: "伦勃朗光" }).click();
        await maybeShot(page, "lighting-panel-dark", page.getByTestId("lighting-stage"));

        // Submit and verify onConfirm receives back-left azimuth + prompt
        await page.getByRole("button", { name: "生成打光" }).click();
        const confirmEvent = await page.evaluate(() =>
            (window as unknown as { __uxEvents: Array<{ type: string; options?: { azimuth: number; lightColor: string; stylePreset: string }; prompt?: string }> }).__uxEvents
                .find((item) => item.type === "lightingConfirm"),
        );
        expect(confirmEvent).toBeDefined();
        expect(confirmEvent!.options!.azimuth).toBeGreaterThan(190);
        expect(confirmEvent!.options!.azimuth).toBeLessThan(275);
        expect(confirmEvent!.options!.lightColor).toBe("#ffd6a0");
        expect(confirmEvent!.options!.stylePreset).toBe("rembrandt");
        expect(confirmEvent!.prompt).toContain("Rembrandt lighting");

        // Light mode lighting panel visual check
        await page.goto(`${server.url}?view=lighting&theme=light`);
        await page.waitForFunction(() => {
            const el = document.querySelector('[data-lighting-pad="true"] img') as HTMLImageElement | null;
            return Boolean(el && el.complete && el.naturalWidth > 0);
        });
        await maybeShot(page, "lighting-panel-light", page.getByTestId("lighting-stage"));
    } finally {
        await page.close();
    }
}, 45_000);

test("inline color grade panel previews live filter on canvas node, supports hold-to-compare original, and saves cleanly", async () => {
    const page = await browser.newPage({ viewport: { width: 920, height: 560 } });
    try {
        await page.goto(`${server.url}?view=color-grade&theme=dark`);
        await page.waitForFunction(() => {
            const el = document.querySelector('[data-testid="live-grade-image-card"] img') as HTMLImageElement | null;
            return Boolean(el && el.complete && el.naturalWidth > 0);
        });

        const liveImg = page.locator('[data-testid="live-grade-image-card"] img');
        expect(await liveImg.evaluate((el) => (el as HTMLElement).style.filter)).toBe("");

        // Click preset -> live filter immediately updates on the canvas image node
        await page.getByRole("button", { name: "电影冷青" }).click();
        const appliedFilter = await liveImg.evaluate((el) => (el as HTMLElement).style.filter);
        expect(appliedFilter).toContain("contrast(116%)");
        expect(appliedFilter).toContain("hue-rotate(14deg)");
        await maybeShot(page, "color-grade-panel-dark", page.getByTestId("color-grade-stage"));

        // Press and hold 原图 -> temporarily clears filter; release -> restores filter
        const compareBtn = page.getByRole("button", { name: "按住对比原图" });
        await compareBtn.hover();
        await page.mouse.down();
        await page.waitForFunction(() => {
            const el = document.querySelector('[data-testid="live-grade-image-card"] img') as HTMLElement | null;
            return Boolean(el) && el!.style.filter === "";
        });
        expect(await liveImg.evaluate((el) => (el as HTMLElement).style.filter)).toBe("");
        await page.mouse.up();
        await page.waitForFunction(() => {
            const el = document.querySelector('[data-testid="live-grade-image-card"] img') as HTMLElement | null;
            return Boolean(el?.style.filter.includes("contrast(116%)"));
        });
        expect(await liveImg.evaluate((el) => (el as HTMLElement).style.filter)).toContain("contrast(116%)");

        // Save new image & create grade node
        await page.getByRole("button", { name: "保存新图" }).click();
        await page.getByRole("button", { name: "调色节点" }).click();
        const events = await page.evaluate(() => (window as unknown as { __uxEvents: Array<{ type: string }> }).__uxEvents);
        expect(events.some((event) => event.type === "colorGradeSave")).toBe(true);
        expect(events.some((event) => event.type === "colorGradeNode")).toBe(true);

        // Light mode color grade + cleaned Angle panel screenshots
        await page.goto(`${server.url}?view=color-grade&theme=light`);
        await page.getByRole("button", { name: "暖阳胶片" }).click();
        await maybeShot(page, "color-grade-panel-light", page.getByTestId("color-grade-stage"));

        await page.goto(`${server.url}?view=angle&theme=dark`);
        await page.waitForFunction(() => Boolean(document.querySelector(".canvas-angle-panel")));
        expect(await page.locator(".canvas-angle-tab").count()).toBe(0);
        await maybeShot(page, "angle-panel-dark", page.getByTestId("angle-stage"));
    } finally {
        await page.close();
    }
}, 45_000);
