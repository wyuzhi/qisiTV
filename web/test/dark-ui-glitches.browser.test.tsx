import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DirectorOnboardingCard } from "../src/components/canvas/director/canvas-director-onboarding";
import { directorOnboardingInitial, resolveDirectorOnboardingView } from "../src/lib/canvas/director/director-onboarding";
import { compileAppStyles, readStyleSheet } from "./helpers/app-styles";

let browser: Browser;
let page: Page;
let appStyles: string;

function parseRgb(color: string): [number, number, number] {
    const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!match) throw new Error(`unexpected color: ${color}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function relativeLuminance([r, g, b]: [number, number, number]) {
    const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fg: string, bg: string) {
    const l1 = relativeLuminance(parseRgb(fg));
    const l2 = relativeLuminance(parseRgb(bg));
    const [lighter, darker] = l1 >= l2 ? [l1, l2] : [l2, l1];
    return (lighter + 0.05) / (darker + 0.05);
}

beforeAll(async () => {
    const marketplaceCss = readStyleSheet("../src/pages/skills/marketplace.css");
    appStyles = await compileAppStyles([marketplaceCss]);
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path): path is string => Boolean(path && existsSync(path)));
    browser = await chromium.launch({ headless: true, executablePath });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
}, 30_000);

afterAll(async () => {
    await browser?.close();
}, 30_000);

test("director onboarding primary button keeps >= 4.5:1 contrast in light and dark themes", async () => {
    const view = resolveDirectorOnboardingView(directorOnboardingInitial)!;
    const cardHtml = renderToStaticMarkup(
        createElement(DirectorOnboardingCard, {
            view,
            busy: false,
            onDismiss: () => undefined,
            onBack: () => undefined,
            onNext: () => undefined,
        }),
    );

    for (const dark of [false, true]) {
        await page.setContent(`<!doctype html><html class="${dark ? "dark" : ""}"><head><style>${appStyles}</style></head><body><div class="app-user-workspace app-product-workspace">${cardHtml}</div></body></html>`);
        const colors = await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll("button"));
            const nextButton = buttons.find((button) => button.textContent?.trim() === "下一步");
            if (!nextButton) throw new Error("missing next button");
            const style = getComputedStyle(nextButton);
            return { color: style.color, backgroundColor: style.backgroundColor };
        });
        expect(contrastRatio(colors.color, colors.backgroundColor)).toBeGreaterThanOrEqual(4.5);
    }
});

test("project create card top border stays below sticky header when hovered", async () => {
    await page.setContent(`<!doctype html>
        <html class="dark"><head><style>${appStyles}</style></head>
        <body>
            <div class="app-user-workspace app-product-workspace">
                <main class="app-section-page studio-collection-page lib-tv-project-page">
                    <div class="app-section-page-content">
                        <header class="app-section-page-header app-page-header">
                            <h1 class="app-page-header-title">全部项目</h1>
                        </header>
                        <div class="collection-content">
                            <div class="mt-4 grid grid-cols-1 gap-4 canvas-collection-grid">
                                <div class="libtv-create-project-entry">
                                    <article class="libtv-create-project-card" role="button" tabindex="0"><strong>开始创作</strong></article>
                                    <p class="libtv-create-project-subtitle">创建新的视频项目</p>
                                </div>
                            </div>
                        </div>
                    </div>
                </main>
            </div>
        </body></html>`);

    const card = page.locator(".libtv-create-project-card");
    const header = page.locator(".app-section-page-header");
    await card.hover();
    await page.waitForTimeout(200);

    const headerBox = (await header.boundingBox())!;
    const cardBox = (await card.boundingBox())!;
    expect(cardBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height + 2);
});

test("skill guide modal header aligns with body padding and never clips against the top edge", async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/skill-guide-modal-harness.tsx"],
        target: "browser",
        define: {
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
            "import.meta.env": "{}",
            "process.env.NODE_ENV": '"production"',
        },
        plugins: [{
            name: "skill-guide-fixture",
            setup(builder) {
                builder.onResolve({ filter: /\?raw$/ }, (args) => ({
                    path: resolve(dirname(args.importer), args.path.replace(/\?raw$/, "")),
                    namespace: "raw-text",
                }));
                builder.onLoad({ filter: /.*/, namespace: "raw-text" }, (args) => ({
                    contents: `export default ${JSON.stringify(readFileSync(args.path, "utf8"))}`,
                    loader: "js",
                }));
                builder.onResolve({ filter: /^@\// }, (args) => ({
                    path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir),
                }));
                builder.onLoad({ filter: /\.(css|svg|png|jpe?g|gif|webp|woff2?)$/ }, () => ({
                    contents: "export default ''",
                    loader: "js",
                }));
            },
        }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = await build.outputs[0]!.text();
    const server = Bun.serve({
        port: 0,
        fetch: (request) => new URL(request.url).pathname === "/harness.js"
            ? new Response(script, { headers: { "Content-Type": "application/javascript" } })
            : new Response(`<!doctype html><html class="dark"><head><meta charset="utf-8"><style>${appStyles}</style></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    });
    const errors: string[] = [];
    const onPageError = (error: Error) => errors.push(error.message);
    page.on("pageerror", onPageError);
    try {
        await page.goto(server.url.toString());
        await page.waitForTimeout(500);
        if (errors.length) throw new Error(`page errors: ${errors.join("; ")}`);
        const title = page.locator(".skill-release-dialog .ant-modal-title");
        await title.waitFor({ timeout: 5_000 });
        await page.waitForFunction(() => {
            const dialog = document.querySelector(".skill-release-dialog");
            if (!dialog) return false;
            const modal = dialog.closest(".ant-modal") ?? dialog;
            const running = modal.getAnimations({ subtree: true }).some((animation) => animation.playState === "running");
            return !running && getComputedStyle(modal).transform === "none";
        }, undefined, { timeout: 5_000 });

        const { containerBox, titleBox, closeBox, markdownBox } = await page.evaluate(() => {
            const rect = (selector: string) => {
                const el = document.querySelector(selector);
                if (!el) throw new Error(`missing element: ${selector}`);
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height };
            };
            return {
                containerBox: rect(".skill-release-dialog .ant-modal-container"),
                titleBox: rect(".skill-release-dialog .ant-modal-title"),
                closeBox: rect(".skill-release-dialog .ant-modal-close"),
                markdownBox: rect(".skill-release-dialog .skill-release-markdown"),
            };
        });

        expect(titleBox.y - containerBox.y).toBeGreaterThanOrEqual(20);
        expect(titleBox.x - containerBox.x).toBeGreaterThanOrEqual(24);
        expect(Math.abs(titleBox.x - markdownBox.x)).toBeLessThanOrEqual(2);
        expect(titleBox.x + titleBox.width).toBeLessThan(closeBox.x);
    } finally {
        page.off("pageerror", onPageError);
        server.stop(true);
    }
});
