import { afterAll, beforeAll, expect, test } from "bun:test";
import type { BunPlugin } from "bun";
import { chromium, type Browser, type Page } from "playwright";

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;

function svgResponse(width: number, height: number, fill: string, label: string) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
        <rect width="100%" height="100%" fill="${fill}"/>
        <text x="50%" y="50%" fill="#ffffff" font-size="48" text-anchor="middle" dominant-baseline="middle">${label}</text>
    </svg>`;
    return new Response(svg, { headers: { "Content-Type": "image/svg+xml" } });
}

beforeAll(async () => {
    const plugins: BunPlugin[] = [
        {
            name: "test-source-alias",
            setup(builder) {
                builder.onResolve({ filter: /^@\// }, (args) => ({
                    path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir),
                }));
            },
        },
    ];

    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/canvas-minimap-batch-harness.tsx"],
        target: "browser",
        define: {
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
            "process.env.NODE_ENV": '"production"',
        },
        plugins,
    });

    if (!build.success) {
        throw new Error(build.logs.join("\n"));
    }

    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = (await build.outputs.find((output) => output.path.endsWith(".css"))?.text()) || "";

    const html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8" />
    <style>
        * { box-sizing: border-box; }
        :root { --fs-label: 11px; --panel-radius: 12px; --canvas-inset-y: 16px; --space-12: 48px; --z-panel: 40; --r-xs: 4px; --r-sm: 6px; --r-md: 8px; }
        html, body, #root { margin: 0; width: 100%; height: 100%; background: #141414; color: #fff; font-family: sans-serif; }
        .fixed { position: fixed; }
        .inset-0 { top: 0; right: 0; bottom: 0; left: 0; }
        .absolute { position: absolute; }
        .relative { position: relative; }
        .flex { display: flex; }
        .inline-flex { display: inline-flex; }
        .grid { display: grid; }
        .flex-col { flex-direction: column; }
        .flex-1 { flex: 1 1 0%; }
        .shrink-0 { flex-shrink: 0; }
        .min-h-0 { min-height: 0; }
        .min-w-0 { min-width: 0; }
        .h-full { height: 100%; }
        .w-full { width: 100%; }
        .size-full { width: 100%; height: 100%; }
        .size-14 { width: 3.5rem; height: 3.5rem; }
        .size-8 { width: 2rem; height: 2rem; }
        .size-7 { width: 1.75rem; height: 1.75rem; }
        .size-4 { width: 1rem; height: 1rem; }
        .size-3\\.5 { width: 0.875rem; height: 0.875rem; }
        .h-12 { height: 3rem; }
        .h-8 { height: 2rem; }
        .h-7 { height: 1.75rem; }
        .left-0 { left: 0; }
        .top-0 { top: 0; }
        .left-6 { left: 1.5rem; }
        [class~="left-1.5"] { left: 6px; }
        [class~="bottom-1.5"] { bottom: 6px; }
        .px-1 { padding-left: 4px; padding-right: 4px; }
        .px-2 { padding-left: 8px; padding-right: 8px; }
        .px-4 { padding-left: 1rem; padding-right: 1rem; }
        .py-px { padding-top: 1px; padding-bottom: 1px; }
        .py-0\\.5 { padding-top: 2px; padding-bottom: 2px; }
        [class~="py-2.5"] { padding-top: 10px; padding-bottom: 10px; }
        [class~="max-w-[7.5rem]"] { max-width: 7.5rem; }
        [class~="max-w-[calc(100%-12px)]"] { max-width: calc(100% - 12px); }
        [class~="text-[9px]"] { font-size: 9px; }
        [class~="text-[var(--fs-label)]"] { font-size: var(--fs-label); }
        .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .whitespace-nowrap { white-space: nowrap; }
        .overflow-hidden { overflow: hidden; }
        .overflow-x-auto { overflow-x: auto; }
        .pointer-events-none { pointer-events: none; }
        .object-cover { object-fit: cover; }
        .object-contain { object-fit: contain; }
        .items-center { align-items: center; }
        .justify-between { justify-content: space-between; }
        .justify-center { justify-content: center; }
        .gap-2 { gap: 0.5rem; }
        [class~="w-max"] { width: max-content; }
        [class~="mx-auto"] { margin-left: auto; margin-right: auto; }
        [class~="lg:flex-row"] { flex-direction: row; }
        [class~="lg:w-[328px]"] { width: 328px; }
        [class~="-translate-y-1/2"] { transform: translateY(-50%); }
        ${css}
    </style>
</head>
<body>
    <div id="root"></div>
    <script type="module" src="/bundle.js"></script>
</body>
</html>`;

    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/bundle.js") {
                return new Response(js, { headers: { "Content-Type": "application/javascript" } });
            }
            if (url.pathname.startsWith("/img/b") || url.pathname.includes("res-b")) {
                const match = url.pathname.match(/b(\d)/);
                const idx = match ? match[1] : "1";
                const colors: Record<string, string> = { "1": "#1d4ed8", "2": "#047857", "3": "#b45309", "4": "#7c3aed" };
                return svgResponse(1600, 900, colors[idx] || "#334155", `BATCH_${idx}`);
            }
            if (url.pathname.startsWith("/api/tasks")) {
                return Response.json({ code: 0, data: [], msg: "ok" });
            }
            if (url.pathname.startsWith("/api/resources/")) {
                if (url.pathname.endsWith("/file")) {
                    const match = url.pathname.match(/res-b(\d)/);
                    const idx = match ? match[1] : "1";
                    return svgResponse(1600, 900, "#1d4ed8", `BATCH_${idx}`);
                }
                const reqResId = decodeURIComponent(url.pathname.split("/")[3] || "res");
                return Response.json({
                    code: 0,
                    data: { resource: { id: reqResId, status: "ready", width: 1600, height: 900, size: 40960, mimeType: "image/png" } },
                    msg: "ok",
                });
            }
            return new Response(html, { headers: { "Content-Type": "text/html" } });
        },
    });

    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (err) => console.error("PAGEERROR:", err));
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForSelector("[data-canvas-minimap]", { timeout: 8000 });
}, 30_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

test("minimap renders clean proportional blocks without overlapping text pills and shows single hover caption", async () => {
    const restState = await page.evaluate(() => {
        const minimap = document.querySelector("[data-canvas-minimap]")!;
        const visibleSpans = Array.from(minimap.querySelectorAll("span")).filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && (el.textContent?.trim().length || 0) > 0;
        });
        const nodeBlocks = Array.from(minimap.querySelectorAll<HTMLElement>("[data-minimap-node-id]"));
        return {
            visibleLabelCount: visibleSpans.length,
            nodeBlockCount: nodeBlocks.length,
        };
    });
    expect(restState.nodeBlockCount).toBe(6);
    expect(restState.visibleLabelCount).toBe(0);

    // Hovering a specific node shows a single compact non-overlapping hover caption
    await page.locator('[data-minimap-node-id="m-vid-1"]').hover();
    const hoverLabel = page.locator("[data-testid='canvas-minimap-hover-label']");
    await hoverLabel.waitFor({ state: "visible", timeout: 2000 });
    expect(await hoverLabel.textContent()).toBe("视频节点1");

    // Moving outside hides the hover caption again
    await page.mouse.move(10, 10);
    await hoverLabel.waitFor({ state: "hidden", timeout: 2000 });
});

test("multi-image batch node opens all generated images in fullscreen viewer from both root and non-primary child", async () => {
    // 1. Open viewer from batch root (collapsed) -> all 4 batch images must be browsable, starting on primary (#1)
    await page.evaluate(() => window.__minimapBatchHarness!.openPreview("batch-root"));
    await page.waitForSelector("[data-testid='canvas-image-viewer-modal']", { timeout: 5000 });
    await page.waitForSelector("[data-testid='canvas-image-filmstrip-item-3']", { timeout: 5000 });

    const rootOpenState = await page.evaluate(() => ({
        filmstripCount: document.querySelectorAll("[data-testid^='canvas-image-filmstrip-item-']").length,
        headerText: document.querySelector("[data-testid='canvas-image-viewer-modal'] header")?.textContent || "",
        promptText: document.querySelector("[data-testid='canvas-image-prompt-box']")?.textContent || "",
    }));
    expect(rootOpenState.filmstripCount).toBe(4);
    expect(rootOpenState.headerText).toContain("第 1 / 4 张");
    expect(rootOpenState.headerText).toContain("当前主图");
    expect(rootOpenState.promptText).toContain("MULTI IMAGE PROMPT 1");

    // ArrowRight switches from primary (#1) to non-primary (#2)
    await page.locator("[data-testid='canvas-image-viewer-modal']").focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => (document.querySelector("[data-testid='canvas-image-prompt-box']")?.textContent || "").includes("MULTI IMAGE PROMPT 2"));

    // Click filmstrip item #3 (index 2) and promote it to primary from inside the viewer
    await page.locator("[data-testid='canvas-image-filmstrip-item-2']").click();
    await page.waitForFunction(() => (document.querySelector("[data-testid='canvas-image-prompt-box']")?.textContent || "").includes("MULTI IMAGE PROMPT 3"));
    await page.locator("[data-testid='canvas-image-set-primary']").click();
    await page.waitForFunction(() => window.__minimapBatchHarness!.getPrimaryImageId() === "batch-c3");
    expect(await page.locator("[data-testid='canvas-image-viewer-modal'] header").textContent()).toContain("当前主图");

    // Open node info from viewer sidebar targets the inspected batch child (batch-c3), not just the root
    await page.locator("[data-testid='canvas-image-open-node-info']").click();
    expect(await page.evaluate(() => window.__minimapBatchHarness!.getOpenedInfoNodeId())).toBe("batch-c3");

    // 2. Open viewer directly on a non-primary batch child (batch-c4) -> starts on #4 with all 4 images in filmstrip
    await page.evaluate(() => window.__minimapBatchHarness!.openPreview("batch-c4"));
    await page.waitForSelector("[data-testid='canvas-image-viewer-modal']", { timeout: 5000 });
    await page.waitForFunction(() => (document.querySelector("[data-testid='canvas-image-viewer-modal'] header")?.textContent || "").includes("第 4 / 4 张"));
    const childOpenState = await page.evaluate(() => ({
        filmstripCount: document.querySelectorAll("[data-testid^='canvas-image-filmstrip-item-']").length,
        promptText: document.querySelector("[data-testid='canvas-image-prompt-box']")?.textContent || "",
        hasSetPrimaryButton: Boolean(document.querySelector("[data-testid='canvas-image-set-primary']")),
    }));
    expect(childOpenState).toEqual({
        filmstripCount: 4,
        promptText: "MULTI IMAGE PROMPT 4",
        hasSetPrimaryButton: true,
    });
});
