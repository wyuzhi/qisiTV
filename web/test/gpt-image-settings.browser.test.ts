import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { compileAppStyles } from "./helpers/app-styles";
import { chromium } from "playwright";

test("GPT Image 39档在设置面板均能点击并原值提交，明暗主题与窄屏可用", async () => {
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/gpt-image-settings-harness.tsx"], target: "browser", define: {
        "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"', "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"', "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
    }, plugins: [{ name: "source", setup(builder) {
        builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
    } }] });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await compileAppStyles(await Promise.all(build.outputs.filter((output) => output.path.endsWith(".css")).map((output) => output.text())));
    const requests: Record<string, unknown>[] = [];
    const server = Bun.serve({ port: 0, async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/harness.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
        if (url.pathname === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
        if (url.pathname === "/api/tasks") {
            requests.push(await request.json());
            return Response.json({ code: 0, data: { id: `fixture-${requests.length}`, status: "queued", projectId: "fixture-project" } });
        }
        if (url.pathname.startsWith("/api/")) return new Response("Unexpected API request", { status: 500 });
        return new Response(`<html class="${url.searchParams.get("theme") === "dark" ? "dark" : ""}"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/harness.css"><body class="app-product-overlays"><div id="root" class="app-product-workspace"></div><script type="module" src="/harness.js"></script></body></html>`, { headers: { "Content-Type": "text/html" } });
    } });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path): path is string => Boolean(path && existsSync(path)));
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
        for (const [width, theme] of [[1280, "light"], [390, "dark"]] as const) {
            const page = await browser.newPage({ viewport: { width, height: 1000 } });
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            await page.route("https://**", (route) => route.abort());
            await page.goto(`${server.url}?theme=${theme}`);
            const formatTitle = page.locator(".image-settings-panel > :last-child").getByText("图片格式", { exact: true });
            const qualityTitle = page.getByText("质量", { exact: true });
            const typography = (element: Element) => {
                const style = window.getComputedStyle(element);
                return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight, style.color];
            };
            expect(await formatTitle.evaluate(typography)).toEqual(await qualityTitle.evaluate(typography));
            const outputOptions = page.getByText("输出设置", { exact: true }).locator("..").locator(".media-output-options");
            const singleOption = outputOptions.locator(".image-output-row");
            expect(await singleOption.count()).toBe(1);
            expect((await singleOption.boundingBox())!.width).toBe((await outputOptions.boundingBox())!.width);
            const ratios = page.locator(".image-size-ratios button");
            expect((await ratios.allTextContents()).slice(0, 5)).toEqual(["16:9", "9:16", "4:3", "3:4", "1:1"]);
            const positions = await Promise.all((await ratios.all()).slice(0, 5).map((button) => button.boundingBox()));
            expect(positions.slice(0, 4).every((box) => box?.y === positions[0]?.y)).toBe(true);
            expect(positions[4]!.y).toBeGreaterThan(positions[0]!.y);
            expect(await page.locator(".image-size-tiers").evaluate((element) => getComputedStyle(element).display)).toBe("grid");
            expect(await page.locator(".image-settings-panel :is(details, .image-size-output)").count()).toBe(0);
            expect(await page.getByRole("button", { name: "自动", exact: true }).count()).toBe(0);
            expect(await page.getByRole("button", { name: "低", exact: true }).getAttribute("aria-pressed")).toBe("true");
            await page.getByRole("button", { name: "校验请求", exact: true }).click();
            await page.waitForFunction(() => Boolean(document.querySelector('[role="status"]')?.textContent));
            expect((requests.at(-1)! as { input: { config: { quality: string } } }).input.config.quality).toBe("low");
            if (process.env.GPT_IMAGE_SETTINGS_SCREENSHOTS) {
                mkdirSync(process.env.GPT_IMAGE_SETTINGS_SCREENSHOTS, { recursive: true });
                await page.screenshot({ path: `${process.env.GPT_IMAGE_SETTINGS_SCREENSHOTS}/image2-default-${theme}-${width}.png`, fullPage: true });
            }
            for (const model of ["gpt-image-2", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst"]) {
                await page.getByRole("combobox", { name: "模型" }).selectOption(`beeftv::${model}`);
                const adaptive = page.locator(".image-size-ratios").getByRole("button", { name: "自适应", exact: true });
                await adaptive.click({ timeout: 2_000 });
                expect(await adaptive.getAttribute("aria-pressed")).toBe("true");
                await page.getByRole("button", { name: "校验请求", exact: true }).click();
                await page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent === "已校验");
                expect(requests.at(-1)).toMatchObject({ input: { config: { model, size: "auto" } } });
                await page.getByRole("button", { name: "1K", exact: true }).click();
                expect(await adaptive.getAttribute("aria-pressed")).toBe("false");
                const qualities = model === "gpt-image-2" ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh", "max"];
                expect(await page.getByRole("button", { name: "最高", exact: true }).count()).toBe(model === "gpt-image-2" ? 0 : 1);
                for (const quality of qualities) {
                    const label = ({ low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高" } as Record<string, string>)[quality]!;
                    await page.getByRole("button", { name: label, exact: true }).click();
                    for (const [tier, size] of [["1K", "1024x1024"], ["2K", "2048x2048"], ["4K", "2880x2880"]]) {
                        await page.getByRole("button", { name: tier, exact: true }).click();
                        expect(JSON.parse((await page.getByTestId("selection").textContent())!)).toEqual({ quality, size });
                        const before = requests.length;
                        await page.getByRole("button", { name: "校验请求", exact: true }).click();
                        await page.waitForFunction(() => Boolean(document.querySelector('[role="status"]')?.textContent));
                        expect(await page.locator('[role="status"]').textContent()).toBe("已校验");
                        expect(requests.length).toBe(before + 1);
                        const body = requests.at(-1)! as { input: { config: Record<string, unknown> } };
                        expect(body.input.config).toMatchObject({ model, quality, size, count: "1" });
                        const box = (await page.getByRole("button", { name: tier, exact: true }).boundingBox())!;
                        expect(box.x + box.width).toBeLessThanOrEqual(width);
                    }
                }
            }
            await page.getByRole("combobox", { name: "模型" }).selectOption("beeftv::dola-seedream-5-0-pro-260628");
            const button = (name: string) => page.getByRole("button", { name, exact: true });
            await button("1.5K").click();
            const outputRows = await outputOptions.locator(":scope > div").all();
            expect(outputRows).toHaveLength(4);
            const [transparent, split, watermark, optimize] = await Promise.all(outputRows.map((row) => row.boundingBox()));
            expect(transparent!.y).toBe(split!.y);
            expect(transparent!.x).toBeLessThan(split!.x);
            expect(watermark!.y).toBe(optimize!.y);
            expect(watermark!.y).toBeGreaterThan(transparent!.y);
            expect(await page.getByText("自定义尺寸", { exact: true }).count()).toBe(0);
            await button("16:9").click();
            expect(await button("1.5K").getAttribute("aria-pressed")).toBe("true");
            const selected = JSON.parse((await page.getByTestId("selection").textContent())!);
            const [w, h] = selected.size.split("x").map(Number);
            expect(w / h).toBeCloseTo(16 / 9);
            expect(await button("16:9").evaluate(el => [getComputedStyle(el).fontSize, getComputedStyle(el).fontWeight])).toEqual(["12px", "500"]);
            await page.getByRole("switch", { name: "透明背景" }).click();
            expect(await button("JPEG").isDisabled()).toBe(true);
            const hint = outputOptions.getByText("需要连接一张带透明区域的参考图。", { exact: true });
            expect((await hint.boundingBox())!.width).toBe((await outputOptions.boundingBox())!.width);
            const layers = page.getByRole("switch", { name: "图层拆分" });
            await layers.click();
            expect(await button("跟随原图").getAttribute("aria-pressed")).toBe("true");
            expect(await button("16:9").count()).toBe(0);
            await layers.click();
            expect(await button("2K").getAttribute("aria-pressed")).toBe("true");
            await button("自适应").click();
            await button("快速").click();
            await button("校验请求").click();
            await page.waitForFunction(() => document.querySelector('[role="status"]')?.textContent === "已校验");
            expect((requests.at(-1)! as { input: { config: Record<string, unknown> } }).input.config)
                .toMatchObject({ size: "2K", seedreamMode: "image", seedreamOptimize: "fast" });
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            expect(errors).toEqual([]);
            if (process.env.GPT_IMAGE_SETTINGS_SCREENSHOTS) {
                mkdirSync(process.env.GPT_IMAGE_SETTINGS_SCREENSHOTS, { recursive: true });
                await page.screenshot({ path: `${process.env.GPT_IMAGE_SETTINGS_SCREENSHOTS}/${theme}-${width}.png`, fullPage: true });
            }
            await page.getByRole("combobox", { name: "模型" }).selectOption("beeftv::doubao-seedream-5-0-260128");
            await page.getByText("生成张数", { exact: true }).waitFor();
            await formatTitle.waitFor();
            await page.getByRole("spinbutton", { name: "关联组图上限", exact: true }).fill("4");
            await page.getByText("生成组数", { exact: true }).waitFor();
            await page.close();
        }
        expect(requests.length).toBe(88);
    } finally { await browser.close(); server.stop(true); }
}, 90000);
