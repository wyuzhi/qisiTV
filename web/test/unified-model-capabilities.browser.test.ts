import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { compileAppStyles } from "./helpers/app-styles";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/unified-capabilities-harness.tsx"],
        target: "browser",
        define: {
            "process.env.NODE_ENV": '"production"',
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
        },
        plugins: [
            {
                name: "source",
                setup(builder) {
                    builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
                    builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
                    builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
                },
            },
        ],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((o) => o.path.endsWith(".js"))!.text();
    const css = await compileAppStyles(await Promise.all(build.outputs.filter((o) => o.path.endsWith(".css")).map((o) => o.text())));
    server = Bun.serve({
        port: 0,
        fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === "/harness.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
            if (url.pathname === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            const dark = url.searchParams.get("theme") !== "light";
            return new Response(
                `<!doctype html><html class="${dark ? "dark" : ""}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/harness.css"><body class="app-product-overlays"><div id="root" class="app-product-workspace"></div><script type="module" src="/harness.js"></script></body></html>`,
                { headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => Boolean(p && existsSync(p)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
}, 30_000);

test("GPT Image 2.6 4列网格、多格式条件控件与自定义像素在深浅主题零错误且可交互", async () => {
    const outDir = process.env.UNIFIED_CAPABILITIES_SCREENSHOTS;
    if (outDir) mkdirSync(outDir, { recursive: true });

    for (const theme of ["dark", "light"] as const) {
        const page = await browser.newPage({ viewport: { width: 820, height: 780 } });
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        try {
            await page.goto(`${server.url}?view=gpt26&theme=${theme}`);
            const panel = page.getByTestId("gpt26-panel");
            await panel.waitFor({ state: "visible" });

            // Verify 4-column grid computed columns
            const cols = await panel.locator(".image-size-ratios").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
            expect(cols).toBe(4);

            // Expand custom dimensions/ratio: ratio lock defaults to unlocked so users can enter W & H freely
            await panel.getByRole("button", { name: "自定义比例 / 尺寸" }).click();
            const lockBtn = panel.getByRole("button", { name: "锁定宽高比" });
            expect(await lockBtn.getAttribute("aria-pressed")).toBe("false");
            await panel.getByLabel("自定义宽度像素").fill("1920");
            await panel.getByLabel("自定义高度像素").fill("1088");
            await panel.getByRole("button", { name: "应用" }).click();
            const stateAfterResize = JSON.parse((await page.getByTestId("gpt26-state").textContent())!);
            expect(stateAfterResize.size).toBe("1920x1088");

            // Also verify direct custom ratio input (ID photo 5:7) previews and applies cleanly
            await panel.getByLabel("自定义宽高比").fill("5:7");
            await panel.locator(".image-custom-ratio-preview").waitFor({ state: "visible" });
            await panel.getByRole("button", { name: "套用" }).click();
            const stateAfterRatio = JSON.parse((await page.getByTestId("gpt26-state").textContent())!);
            expect(stateAfterRatio.size).toMatch(/^\d+x\d+$/);
            const [rw, rh] = stateAfterRatio.size.split("x").map(Number);
            expect(rw % 16).toBe(0);
            expect(rh % 16).toBe(0);
            expect(Math.abs(rw / rh - 5 / 7)).toBeLessThan(0.02);

            if (outDir) {
                await page.screenshot({ path: `${outDir}/beeftv-gpt26-popover-${theme}.png`, fullPage: true });
            }

            // Switch to GIF and verify conditional controls appear
            await panel.getByRole("button", { name: "GIF", exact: true }).click();
            await panel.getByLabel("GIF 帧数").waitFor({ state: "visible" });
            expect(await panel.getByLabel("单帧时长 (ms)").isVisible()).toBe(true);

            // Switch to SVG and verify SVG reasoning effort appears while GIF controls hide
            await panel.getByRole("button", { name: "SVG", exact: true }).click();
            await panel.getByRole("group", { name: "SVG 推理强度" }).waitFor({ state: "visible" });
            expect(await panel.getByLabel("GIF 帧数").count()).toBe(0);

            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            expect(errors).toEqual([]);
        } finally {
            await page.close();
        }
    }
}, 45_000);

test("Seedream 5.5 图层拆分条件控件、Seedance 2.5 联网搜索与模型选择器置顶/隐藏/不兼容原因", async () => {
    const outDir = process.env.UNIFIED_CAPABILITIES_SCREENSHOTS;
    if (outDir) mkdirSync(outDir, { recursive: true });

    const page = await browser.newPage({ viewport: { width: 1120, height: 760 } });
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    try {
        await page.goto(`${server.url}?view=showcase&theme=dark&layers=1`);
        await page.getByLabel("最大图层数").waitFor({ state: "visible" });
        await page.getByText("联网搜索", { exact: true }).waitFor({ state: "visible" });

        // Open ModelPicker and verify pinned section, hidden model exclusion, and disabled reason
        await page.locator(".canvas-composer-model-picker").click();
        await page.getByText("常用模型").waitFor({ state: "visible" });
        expect(await page.locator('button[role="option"]', { hasText: "Midjourney v8.2" }).count()).toBe(0);
        const disabledOption = page.locator('button[role="option"]', { hasText: "MOSS Image" }).first();
        await disabledOption.waitFor({ state: "visible" });
        expect(await disabledOption.isDisabled()).toBe(true);
        expect(await disabledOption.locator(".provider-model-disabled-reason").innerText()).toBe("仅支持文生图");

        if (outDir) {
            await page.screenshot({ path: `${outDir}/beeftv-seedream-and-picker-dark.png`, fullPage: true });
        }
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 45_000);

test("Seedream 5.5 档位升序、证件照小尺寸一键同比例放大与跨档位保持自定义比例", async () => {
    const outDir = process.env.UNIFIED_CAPABILITIES_SCREENSHOTS;
    if (outDir) mkdirSync(outDir, { recursive: true });

    for (const theme of ["dark", "light"] as const) {
        const page = await browser.newPage({ viewport: { width: 1120, height: 780 } });
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        try {
            await page.goto(`${server.url}?view=showcase&theme=${theme}`);
            const panel = page.getByTestId("seedream55-panel");
            await panel.waitFor({ state: "visible" });

            // Tier buttons must be sorted 1K -> 1.5K -> 2K even when server values are unsorted
            const tierLabels = await panel.locator(".image-size-tiers button").allTextContents();
            expect(tierLabels).toEqual(["1K", "1.5K", "2K"]);

            // Switch to 1K and open custom panel; enter 1-inch ID photo pixels 295x413
            await panel.getByRole("button", { name: "1K", exact: true }).click();
            await panel.getByRole("button", { name: "自定义比例 / 尺寸" }).click();
            await panel.getByLabel("自定义宽度像素").fill("295");
            await panel.getByLabel("自定义高度像素").fill("413");
            await panel.getByRole("button", { name: "应用" }).click();

            // Plain-Chinese error + one-click proportional upscale button appear
            const alertText = await panel.getByRole("alert").textContent();
            expect(alertText).toContain("尺寸偏小");
            expect(alertText).toContain("92 万像素");
            const suggestBtn = panel.locator(".image-custom-suggestion-btn");
            await suggestBtn.waitFor({ state: "visible" });
            expect(await suggestBtn.textContent()).toContain("按同比例放大为");

            if (outDir) {
                await page.screenshot({ path: `${outDir}/beeftv-seedream-custom-suggestion-${theme}.png`, fullPage: true });
            }

            // Clicking the suggestion applies the upscaled size cleanly
            await suggestBtn.click();
            expect(await panel.getByRole("alert").count()).toBe(0);
            const afterSuggest = JSON.parse((await page.getByTestId("seedream55-state").textContent())!);
            const [sw, sh] = afterSuggest.size.split("x").map(Number);
            expect(sw * sh).toBeGreaterThanOrEqual(921600);
            expect(Math.abs(sw / sh - 295 / 413)).toBeLessThan(0.02);

            // Locking aspect ratio and then picking a 16:9 preset updates the locked ratio cleanly
            await panel.getByRole("button", { name: "锁定宽高比" }).click();
            await panel.locator(".image-size-ratios button", { hasText: "16:9" }).first().click();
            await panel.getByLabel("自定义宽度像素").fill("1600");
            const syncedHeight = Number(await panel.getByLabel("自定义高度像素").inputValue());
            expect(Math.abs(1600 / syncedHeight - 16 / 9)).toBeLessThan(0.03);
            await panel.getByRole("button", { name: "解锁宽高比" }).click();
            // Re-apply 295:413 custom size before checking 2K scaling
            await panel.getByLabel("自定义宽高比").fill("5:7");
            await panel.getByRole("button", { name: "套用" }).click();

            // Switching to 2K preserves the custom aspect ratio instead of resetting to adaptive
            await panel.getByRole("button", { name: "2K", exact: true }).click();
            const after2K = JSON.parse((await page.getByTestId("seedream55-state").textContent())!);
            const [w2k, h2k] = after2K.size.split("x").map(Number);
            expect(w2k * h2k).toBeGreaterThan(2_500_000);
            expect(w2k * h2k).toBeLessThanOrEqual(4_624_220);
            expect(Math.abs(w2k / h2k - 295 / 413)).toBeLessThan(0.02);

            // Direct ratio input 35:45 also works immediately
            await panel.getByLabel("自定义宽高比").fill("35:45");
            await panel.getByRole("button", { name: "套用" }).click();
            const afterRatio = JSON.parse((await page.getByTestId("seedream55-state").textContent())!);
            const [rw, rh] = afterRatio.size.split("x").map(Number);
            expect(rw * rh).toBeGreaterThanOrEqual(921600);
            expect(rw * rh).toBeLessThanOrEqual(4_624_220);
            expect(Math.abs(rw / rh - 35 / 45)).toBeLessThan(0.02);

            expect(errors).toEqual([]);
        } finally {
            await page.close();
        }
    }
}, 45_000);

test("设置页官方模型置顶隐藏与 BYOK 能力模板/音频编辑器渲染完整", async () => {
    const outDir = process.env.UNIFIED_CAPABILITIES_SCREENSHOTS;
    if (outDir) mkdirSync(outDir, { recursive: true });

    const page = await browser.newPage({ viewport: { width: 1080, height: 820 } });
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    try {
        await page.goto(`${server.url}?view=settings&theme=dark`);
        await page.getByText("一键套用能力模板").first().waitFor({ state: "visible" });
        await page.getByText("音频能力参数").waitFor({ state: "visible" });
        await page.getByText("置顶或隐藏仅影响创作选择器").waitFor({ state: "visible" });
        if (outDir) {
            await page.screenshot({ path: `${outDir}/beeftv-byok-templates-settings.png`, fullPage: true });
        }
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 45_000);
