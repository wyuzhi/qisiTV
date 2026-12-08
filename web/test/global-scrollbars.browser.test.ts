import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { productCss } from "./fixtures/product-css";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

type SamplePoint = { x: number; y: number };

async function sampleScreenshotPixels(
    page: Page,
    rect: { x: number; y: number; width: number; height: number },
    points: readonly SamplePoint[],
) {
    const buffer = await page.screenshot({ clip: rect });
    const dataUrl = `data:image/png;base64,${buffer.toString("base64")}`;
    return page.evaluate(
        async ({ src, coords }) => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const canvas = document.createElement("canvas");
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext("2d")!;
            ctx.drawImage(img, 0, 0);
            return coords.map(({ x, y }) => {
                const [r, g, b, a] = ctx.getImageData(x, y, 1, 1).data;
                return { r, g, b, a };
            });
        },
        { src: dataUrl, coords: points },
    );
}

beforeAll(async () => {
    const css = [
        await productCss(),
        await Bun.file(import.meta.dir + "/../src/components/account-settings/account-settings.css").text(),
        await Bun.file(import.meta.dir + "/../src/pages/home/home-dashboard.css").text(),
    ].join("\n");

    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/style.css") {
                return new Response(css, { headers: { "Content-Type": "text/css; charset=utf-8" } });
            }
            const dark = url.searchParams.get("dark") === "1";
            return new Response(
                `<!doctype html>
<html class="${dark ? "dark" : ""}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="stylesheet" href="/style.css" />
  <style>
    html, body { overflow: auto; }
    .probe-grid { display: grid; grid-template-columns: repeat(3, 240px); gap: 16px; padding: 24px; }
    .probe-box { width: 240px; height: 180px; overflow-y: scroll; background: var(--surface); border: 0; padding: 0; line-height: 24px; }
    .probe-tall { height: 900px; }
  </style>
</head>
<body class="app-user-workspace app-product-workspace">
  <div class="probe-grid">
    <section id="settings-pane" class="account-settings-content probe-box" style="padding: 0;"><div class="probe-tall"></div></section>
    <div id="home-pane" class="beeftv-home probe-box" style="height: 180px; padding: 0;"><div class="probe-tall"></div></div>
    <textarea id="prompt-textarea" class="probe-box" style="color: transparent;">${"\n".repeat(40)}</textarea>
    <pre id="thin-pre" class="thin-scrollbar probe-box" style="color: transparent;">${"\n".repeat(40)}</pre>
    <div id="hover-pane" class="hover-scrollbar probe-box"><div class="probe-tall"></div></div>
    <div id="director-pane" class="director-scroll probe-box"><div class="probe-tall"></div></div>
    <div id="provider-menu" class="provider-model-options probe-box" style="display: block;"><div class="probe-tall"></div></div>
    <div id="cm-pane" class="cm-scroller probe-box"><div class="probe-tall"></div></div>
    <div id="hide-pane" class="hide-scrollbar probe-box"><div class="probe-tall"></div></div>
    <aside class="app-workspace-sidebar" style="width: 240px; height: 180px;"><div id="sidebar-scroll" class="app-workspace-sidebar-scroll-area probe-box"><div class="probe-tall"></div></div></aside>
    <div id="storyboard-header" class="storyboard-header-gutter probe-box"><div class="probe-tall"></div></div>
    <div id="storyboard-body" class="storyboard-scrollbar probe-box"><div class="probe-tall"></div></div>
    <section class="director-sequencer" style="background: var(--director-sequencer-surface);"><div id="sequencer-scroll" class="thin-scrollbar probe-box" style="background: var(--director-sequencer-surface);"><div class="probe-tall"></div></div></section>
    <nav id="mobile-settings-nav" class="account-settings-nav" style="width: 240px; height: 48px; overflow-x: scroll;"><div style="width: 600px; height: 24px;"></div></nav>
  </div>
</body>
</html>`,
                { headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
        },
    });

    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
        (path): path is string => Boolean(path && existsSync(path)),
    );
    browser = await chromium.launch({
        executablePath,
        headless: true,
        ignoreDefaultArgs: ["--hide-scrollbars"],
    });
}, 60000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

for (const dark of [false, true]) {
    test(`global scrollbars render thin trackless capsules without Chromium fallback (dark=${dark})`, async () => {
        const page = await browser.newPage({ viewport: { width: 1024, height: 1100 }, deviceScaleFactor: 1 });
        try {
            await page.goto(`${server.url}?dark=${dark ? 1 : 0}`);
            await page.mouse.move(2, 2);

            const metrics = await page.evaluate(() => {
                const read = (id: string) => {
                    const el = document.getElementById(id)!;
                    const style = getComputedStyle(el);
                    return {
                        gutter: el.offsetWidth - el.clientWidth,
                        scrollbarWidth: style.scrollbarWidth,
                        scrollbarColor: style.scrollbarColor,
                    };
                };
                return {
                    settings: read("settings-pane"),
                    home: read("home-pane"),
                    textarea: read("prompt-textarea"),
                    thinPre: read("thin-pre"),
                    hover: read("hover-pane"),
                    director: read("director-pane"),
                    providerMenu: read("provider-menu"),
                    cm: read("cm-pane"),
                    hidden: read("hide-pane"),
                    sidebar: read("sidebar-scroll"),
                    storyboardHeader: read("storyboard-header"),
                    storyboardBody: read("storyboard-body"),
                    sequencer: read("sequencer-scroll"),
                };
            });

            // Standard containers use 10px lane without Chromium scrollbar-width/color override
            expect(metrics.settings).toEqual({ gutter: 10, scrollbarWidth: "auto", scrollbarColor: "auto" });
            expect(metrics.home).toEqual({ gutter: 10, scrollbarWidth: "auto", scrollbarColor: "auto" });

            // Compact input & utility scroll containers use 8px lane without Chromium fallback
            for (const key of ["textarea", "thinPre", "hover", "director", "providerMenu", "cm", "sequencer"] as const) {
                expect(metrics[key]).toEqual({ gutter: 8, scrollbarWidth: "auto", scrollbarColor: "auto" });
            }

            // Explicitly hidden scrollbars keep 0px gutter
            expect(metrics.hidden.gutter).toBe(0);
            expect(metrics.sidebar.gutter).toBe(0);

            // Storyboard header gutter stays matched to storyboard body width (12px)
            expect(metrics.storyboardHeader).toEqual({ gutter: 12, scrollbarWidth: "auto", scrollbarColor: "auto" });
            expect(metrics.storyboardBody).toEqual({ gutter: 12, scrollbarWidth: "auto", scrollbarColor: "auto" });

            // Visual pixel verification on settings pane, textarea, and always-dark director sequencer:
            // track is transparent (matches surface), no bottom arrow buttons, thumb visibly painted
            for (const [id, gutter] of [["settings-pane", 10], ["prompt-textarea", 8], ["sequencer-scroll", 8]] as const) {
                const box = (await page.locator(`#${id}`).boundingBox())!;
                const clip = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
                const centerX = clip.width - Math.floor(gutter / 2);
                const [surfacePx, thumbPx, lowerTrackPx, bottomArrowAreaPx] = await sampleScreenshotPixels(page, clip, [
                    { x: 8, y: clip.height - 8 },
                    { x: centerX, y: 24 },
                    { x: centerX, y: clip.height - 20 },
                    { x: centerX, y: clip.height - 4 },
                ]);

                expect(lowerTrackPx).toEqual(surfacePx);
                expect(bottomArrowAreaPx).toEqual(surfacePx);
                const contrastDelta = Math.abs(thumbPx!.r - surfacePx!.r) + Math.abs(thumbPx!.g - surfacePx!.g) + Math.abs(thumbPx!.b - surfacePx!.b);
                expect(contrastDelta).toBeGreaterThan(20);
            }

            // .hover-scrollbar reveals its thumb on container hover in Chromium via custom property
            const hoverBox = (await page.locator("#hover-pane").boundingBox())!;
            const hoverClip = { x: Math.round(hoverBox.x), y: Math.round(hoverBox.y), width: Math.round(hoverBox.width), height: Math.round(hoverBox.height) };
            const [hoverSurfaceRest, hoverThumbRest] = await sampleScreenshotPixels(page, hoverClip, [
                { x: 8, y: 24 },
                { x: hoverClip.width - 4, y: 24 },
            ]);
            expect(hoverThumbRest).toEqual(hoverSurfaceRest);
            await page.mouse.move(hoverBox.x + 40, hoverBox.y + 40);
            const [hoverSurfaceActive, hoverThumbActive] = await sampleScreenshotPixels(page, hoverClip, [
                { x: 8, y: 24 },
                { x: hoverClip.width - 4, y: 24 },
            ]);
            const hoverDelta = Math.abs(hoverThumbActive!.r - hoverSurfaceActive!.r) + Math.abs(hoverThumbActive!.g - hoverSurfaceActive!.g) + Math.abs(hoverThumbActive!.b - hoverSurfaceActive!.b);
            expect(hoverDelta).toBeGreaterThan(20);

            // Storyboard header gutter thumb remains invisible even when hovered
            const headerBox = (await page.locator("#storyboard-header").boundingBox())!;
            await page.mouse.move(headerBox.x + headerBox.width - 6, headerBox.y + 30);
            const headerClip = { x: Math.round(headerBox.x), y: Math.round(headerBox.y), width: Math.round(headerBox.width), height: Math.round(headerBox.height) };
            const [headerSurface, headerGutter] = await sampleScreenshotPixels(page, headerClip, [
                { x: 8, y: 30 },
                { x: headerClip.width - 6, y: 30 },
            ]);
            expect(headerGutter).toEqual(headerSurface);

            // Mobile settings horizontal nav hides scrollbar cleanly
            await page.setViewportSize({ width: 640, height: 1100 });
            const mobileGutter = await page.evaluate(() => {
                const nav = document.getElementById("mobile-settings-nav")!;
                return nav.offsetHeight - nav.clientHeight;
            });
            expect(mobileGutter).toBe(0);
        } finally {
            await page.close();
        }
    }, 30000);
}
