import { workspaceRouteStub } from "./helpers/workspace-route-stub";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { readAppGlobalsSource } from "./helpers/app-styles";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const version = readFileSync(new URL("../../VERSION", import.meta.url), "utf8").trim();

beforeAll(async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/canvas-multi-project-sidebar-harness.tsx"],
        target: "browser",
        define: {
            __APP_VERSION__: JSON.stringify(version),
            "import.meta.env.VITE_APP_VERSION": JSON.stringify(version),
            "import.meta.env.VITE_BUILD_COMMIT": '"test"',
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
            "process.env.NODE_ENV": '"production"',
        },
        plugins: [{
            name: "source",
            setup(builder) {
                const globalsCssPath = Bun.resolveSync("../src/styles/globals.css", import.meta.dir);
                builder.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: "test-url" }));
                builder.onLoad({ filter: /.*/, namespace: "test-url" }, () => ({ contents: 'export default "";', loader: "js" }));
                builder.onResolve({ filter: /^@\/.*\?raw$/ }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2, -4), import.meta.dir), namespace: "test-raw" }));
                builder.onLoad({ filter: /.*/, namespace: "test-raw" }, async (args) => ({
                    contents: `export default ${JSON.stringify(args.path === globalsCssPath ? readAppGlobalsSource() : await Bun.file(args.path).text())};`,
                    loader: "js",
                }));
                builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
                builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
                builder.onResolve({ filter: /^@\/lib\/workspace-route-modules$/ }, () => ({ path: "workspace-route-modules", namespace: "test-preload" }));
                builder.onLoad({ filter: /.*/, namespace: "test-preload" }, () => ({ contents: workspaceRouteStub, loader: "js" }));
                builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
            },
        }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = (await build.outputs.find((output) => output.path.endsWith(".css"))?.text()) || "";
    const ok = (data: unknown) => Response.json({ code: 0, data });

    server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            const path = url.pathname;
            if (path === "/harness.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
            if (path === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            if (path === "/api/assistant/ui-session") {
                return ok({ token: "test-ui-session", expiresAt: new Date(Date.now() + 600_000).toISOString() });
            }
            if (path === "/api/assistant/active-summary") {
                return ok({
                    hostReachable: true,
                    sessions: [
                        { canvasId: "proj-agent", sessionId: "durable:s-agent", turnId: "turn-agent-1", busy: true, phase: "running" },
                        { canvasId: "proj-approval", sessionId: "durable:s-approval", turnId: "turn-approval-1", busy: true, phase: "approval", pendingApprovalCount: 1 },
                    ],
                    activeTasks: [
                        { canvasId: "proj-gpu", runningCount: 2, queuedCount: 0, totalCount: 2 },
                    ],
                    pendingApprovals: [
                        {
                            proposalId: "ap-demo-1",
                            canvasId: "proj-approval",
                            sessionId: "durable:s-approval",
                            turnId: "turn-approval-1",
                            toolName: "canvas_generation_submit",
                            kind: "video",
                            summary: "批量生成 4 个镜头视频",
                            estimatedCny: 6.4,
                        },
                        {
                            proposalId: "ap-demo-2",
                            canvasId: "proj-gpu",
                            sessionId: "durable:s-gpu",
                            turnId: "turn-gpu-1",
                            toolName: "canvas_generation_submit",
                            kind: "image",
                            summary: "生成 8 张分镜关键帧",
                            estimatedCny: 2.4,
                        },
                    ],
                });
            }
            if (path.startsWith("/api/")) return ok({});
            return new Response(
                `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
                { headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
        },
    });
    browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});

test("canvas route supports pinnable multi-project left sidebar, displays GPU generation status, and switches projects cleanly", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
        await page.goto(`${server.url}?route=/canvas/proj-agent&theme=dark`, { waitUntil: "networkidle" });
        await page.getByTestId("canvas-stage").waitFor({ state: "visible" });

        // 1. Default state: sidebar is hidden on canvas, top-left toggle shows pending approval count badge (no duplicate running capsule).
        expect(await page.locator('[data-canvas-sidebar="open"]').count()).toBe(0);
        const toggleBtn = page.getByRole("button", { name: "展开项目侧栏" });
        await toggleBtn.waitFor({ state: "visible" });
        expect(await toggleBtn.locator(".canvas-topbar-sidebar-toggle-badge").innerText()).toBe("2");
        expect(await page.getByRole("button", { name: "进行中的项目" }).count()).toBe(0);

        // 1b. Slimmed top-left canvas menu exposes only current-canvas actions (rename, multi-canvas switcher, download/export current canvas, delete current canvas).
        const projectMenuBtn = page.getByRole("button", { name: "打开项目菜单" });
        await projectMenuBtn.click();
        const projectMenu = page.locator(".canvas-topbar-project-menu-panel");
        await projectMenu.waitFor({ state: "visible" });
        const menuText = await projectMenu.innerText();
        expect(menuText).toContain("重命名");
        expect(menuText).toContain("主画布");
        expect(menuText).toContain("分镜备选");
        expect(menuText).toContain("下载当前画布素材");
        expect(menuText).toContain("导出当前画布");
        expect(menuText).toContain("删除当前画布");
        expect(menuText).not.toContain("回到主页");
        expect(menuText).not.toContain("全部项目");
        expect(menuText).not.toContain("创建新项目");
        expect(menuText).not.toContain("设置");
        expect(menuText).not.toContain("导出全部画布");
        await projectMenu.getByRole("button", { name: "重命名", exact: true }).click();
        const titleInput = page.getByRole("textbox", { name: "画布名称" });
        await titleInput.waitFor({ state: "visible" });
        await titleInput.fill("短剧分镜主项目-已改名");
        await titleInput.press("Enter");
        await page.waitForFunction(() => document.querySelector('button[aria-label="打开项目菜单"]')?.textContent?.includes("短剧分镜主项目-已改名"));

        // 2. Click toggle button to pin left multi-project rail open inside canvas (real .app-user-workspace without .app-product-workspace).
        await toggleBtn.click();
        const sidebar = page.locator('[data-canvas-sidebar="open"]');
        await sidebar.waitFor({ state: "visible" });
        // Expanded sidebar hides the duplicate top-bar toggle so only the sidebar's own collapse button remains.
        expect(await page.locator(".canvas-topbar-sidebar-toggle").count()).toBe(0);

        // Verify real product sidebar geometry (240px) & solid "新建创作" button styling even without .app-product-workspace.
        const sidebarMetrics = await page.evaluate(() => {
            const aside = document.querySelector('[data-canvas-sidebar="open"]') as HTMLElement | null;
            const newBtn = document.querySelector('[data-canvas-sidebar="open"] [data-nav-id="new"]') as HTMLElement | null;
            const projectNav = document.querySelector('[data-canvas-sidebar="open"] [data-nav-id="canvas"]') as HTMLElement | null;
            return {
                width: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
                newBtnBg: newBtn ? getComputedStyle(newBtn).backgroundColor : "",
                projectNavCurrent: projectNav?.getAttribute("aria-current") ?? null,
            };
        });
        expect(sidebarMetrics.width).toBe(240);
        expect(sidebarMetrics.newBtnBg).not.toBe("rgba(0, 0, 0, 0)");
        expect(sidebarMetrics.projectNavCurrent).toBeNull();

        // Single-line Antigravity-style rows: titles + right-aligned colored dots, full status detail in hover title (no verbose subtitle lines).
        const sidebarText = await sidebar.innerText();
        expect(sidebarText).toContain("待确认");
        expect(sidebarText).toContain("进行中");
        expect(sidebarText).toContain("短剧分镜主项目");
        expect(sidebarText).toContain("赛博雨夜分镜批量生成");
        expect(sidebarText).toContain("广告片成片审批");
        expect(sidebarText).toContain("分镜脚本草稿");
        expect(sidebarText).not.toContain("思考中");
        expect(sidebarText).not.toContain("生成中 · 2 个任务");
        expect(await sidebar.locator('.workspace-active-project-row .workspace-project-status-dot[data-phase="running"]').count()).toBe(1);
        expect(await sidebar.locator('.workspace-active-project-row .workspace-project-status-dot[data-phase="generating"]').count()).toBe(1);
        expect(await sidebar.locator('.workspace-active-project-row .workspace-project-status-dot[data-phase="approval"]').count()).toBe(1);
        expect(await sidebar.locator(".workspace-active-project-main", { hasText: "赛博雨夜分镜批量生成" }).getAttribute("title")).toContain("生成中 · 2 个任务");

        // 2b. Quiet borderless "待确认" inbox row opens glass macOS stack with split batch dropdown,
        //     Escape closes ONLY the nested dropdown first (second Escape closes popover),
        //     and non-canvas overlay classes (body.app-spatial-overlays / app-product-overlays) never break the glass shell.
        await page.evaluate(() => {
            document.body.classList.add("app-spatial-overlays", "app-product-overlays");
        });
        await sidebar.getByRole("button", { name: "待确认 2 项" }).click();
        const stackSheet = page.locator('[data-approval-view-mode="stack"]');
        await stackSheet.waitFor({ state: "visible" });
        const glassContainerBg = await page.evaluate(() => {
            const el = document.querySelector(".workspace-glass-popover-container") as HTMLElement | null;
            return el ? { bg: getComputedStyle(el).backgroundColor, border: getComputedStyle(el).borderTopWidth } : null;
        });
        expect(glassContainerBg).toEqual({ bg: "rgba(0, 0, 0, 0)", border: "0px" });

        await stackSheet.getByRole("button", { name: "批量审批选项" }).click();
        expect(await stackSheet.getByRole("menuitem", { name: /全部放行/ }).count()).toBe(1);
        expect(await stackSheet.getByRole("menuitem", { name: /全部拒绝/ }).count()).toBe(1);
        // First Escape must close ONLY the batch dropdown, keeping the stack popover open.
        await page.keyboard.press("Escape");
        expect(await stackSheet.getByRole("menuitem", { name: /全部放行/ }).count()).toBe(0);
        expect(await stackSheet.isVisible()).toBe(true);

        await stackSheet.getByRole("button", { name: "展开全部列表" }).click();
        const listSheet = page.locator('[data-approval-view-mode="list"]');
        await listSheet.waitFor({ state: "visible" });
        await listSheet.getByRole("button", { name: "全部处理" }).click();
        expect(await listSheet.getByRole("menuitem", { name: /全部放行/ }).count()).toBe(1);
        // First Escape closes dropdown; second Escape closes the popover itself.
        await page.keyboard.press("Escape");
        expect(await listSheet.getByRole("menuitem", { name: /全部放行/ }).count()).toBe(0);
        expect(await listSheet.isVisible()).toBe(true);
        await page.keyboard.press("Escape");
        await listSheet.waitFor({ state: "hidden" });
        await page.evaluate(() => {
            document.body.classList.remove("app-spatial-overlays", "app-product-overlays");
        });

        // 3. Switch to the GPU-generating project directly from the canvas sidebar:
        //    route updates to /canvas/proj-gpu and the sidebar stays pinned open on desktop!
        await sidebar.locator(".workspace-active-project-main", { hasText: "赛博雨夜分镜批量生成" }).click();
        await page.locator('[data-canvas-id="proj-gpu"]').waitFor({ state: "visible" });
        expect(await page.getByTestId("active-canvas-heading").innerText()).toContain("赛博雨夜分镜批量生成");
        expect(await page.locator('[data-canvas-sidebar="open"]').count()).toBe(1);
        expect(await sidebar.locator('.workspace-active-project-row[data-current="true"]').innerText()).toContain("赛博雨夜分镜批量生成");

        // 4. Optional screenshot capture for visual review when BEEFTV_CAPTURE_SCREENSHOT_DIR is set.
        const shotDir = process.env.BEEFTV_CAPTURE_SCREENSHOT_DIR;
        if (shotDir) {
            await page.screenshot({ path: `${shotDir}/canvas-multi-project-sidebar-dark.png` });
        }

        // 5. Keyboard shortcut (Control/Meta + \) collapses & re-opens sidebar, ignores repeat, and skips open dialogs.
        await page.keyboard.press("Control+\\");
        await page.waitForFunction(() => document.querySelectorAll('[data-canvas-sidebar="open"]').length === 0);
        await page.keyboard.press("Control+\\");
        await sidebar.waitFor({ state: "visible" });

        // Visible modal dialog must block Control+\ from toggling sidebar underneath.
        await page.evaluate(() => {
            const dlg = document.createElement("div");
            dlg.setAttribute("role", "dialog");
            dlg.setAttribute("aria-modal", "true");
            dlg.id = "test-blocking-dialog";
            dlg.textContent = "dialog";
            document.body.appendChild(dlg);
        });
        await page.keyboard.press("Control+\\");
        expect(await page.locator('[data-canvas-sidebar="open"]').count()).toBe(1);
        await page.evaluate(() => document.getElementById("test-blocking-dialog")?.remove());

        // Hidden AntD modal portal (display: none) and canvas minimap (role="dialog" + data-canvas-minimap) must NOT block Control+\.
        await page.evaluate(() => {
            const hiddenModal = document.createElement("div");
            hiddenModal.className = "ant-modal-wrap";
            hiddenModal.id = "test-hidden-antd-modal";
            hiddenModal.style.display = "none";
            hiddenModal.textContent = "hidden";
            document.body.appendChild(hiddenModal);

            const minimap = document.createElement("div");
            minimap.setAttribute("role", "dialog");
            minimap.setAttribute("data-canvas-minimap", "true");
            minimap.id = "test-canvas-minimap";
            minimap.textContent = "minimap";
            document.body.appendChild(minimap);
        });
        await page.keyboard.press("Control+\\");
        await page.waitForFunction(() => document.querySelectorAll('[data-canvas-sidebar="open"]').length === 0);
        await page.keyboard.press("Control+\\");
        await sidebar.waitFor({ state: "visible" });
        await page.evaluate(() => {
            document.getElementById("test-hidden-antd-modal")?.remove();
            document.getElementById("test-canvas-minimap")?.remove();
        });

        // 6. Focus mode temporarily hides canvas sidebar without erasing user's persisted open preference.
        await page.evaluate(() => (window as unknown as { __setCanvasFocusMode?: (v: boolean) => void }).__setCanvasFocusMode?.(true));
        await page.waitForFunction(() => document.querySelectorAll('[data-canvas-sidebar="open"]').length === 0);
        await page.keyboard.press("Control+\\");
        expect(await page.locator('[data-canvas-sidebar="open"]').count()).toBe(0);
        await page.evaluate(() => (window as unknown as { __setCanvasFocusMode?: (v: boolean) => void }).__setCanvasFocusMode?.(false));
        await sidebar.waitFor({ state: "visible" });

        // 7. Mobile viewport (< 1024px): sidebar drawer & scrim stack ABOVE high z-index (150) canvas overlays.
        await page.setViewportSize({ width: 820, height: 900 });
        const mobileHit = await page.evaluate(() => {
            const target = document.elementFromPoint(120, 150);
            return Boolean(target?.closest('[data-canvas-sidebar="open"]'));
        });
        expect(mobileHit).toBe(true);
        await page.setViewportSize({ width: 1440, height: 900 });

        // 8. Reload preserves pinned open state, and light theme renders cleanly without .app-product-workspace.
        await page.goto(`${server.url}?route=/canvas/proj-gpu&theme=light`, { waitUntil: "networkidle" });
        await sidebar.waitFor({ state: "visible" });
        if (shotDir) {
            await page.screenshot({ path: `${shotDir}/canvas-multi-project-sidebar-light.png` });
        }

        // 9. Read-only canvas suppresses sidebar even when localStorage has it pinned open, and ignores Control+\.
        await page.goto(`${server.url}?route=/canvas/proj-gpu%3Freadonly%3D1&readonly=1&theme=dark`, { waitUntil: "networkidle" });
        expect(await page.locator('[data-canvas-sidebar="open"]').count()).toBe(0);
        await page.keyboard.press("Control+\\");
        expect(await page.locator('[data-canvas-sidebar="open"]').count()).toBe(0);

        // 10. Normal route restores pinned open state, exposes hover archive + unified more/right-click project menu, and collapse button closes it.
        await page.goto(`${server.url}?route=/canvas/proj-gpu&theme=dark`, { waitUntil: "networkidle" });
        await sidebar.waitFor({ state: "visible" });
        const gpuRow = sidebar.locator(".workspace-active-project-row").filter({ hasText: "赛博雨夜分镜批量生成" });
        await gpuRow.hover();
        const archiveBtn = sidebar.getByRole("button", { name: "归档项目 赛博雨夜分镜批量生成" });
        expect(await archiveBtn.count()).toBe(1);
        expect(await archiveBtn.isDisabled()).toBe(true);
        const moreBtn = sidebar.getByRole("button", { name: "更多选项 赛博雨夜分镜批量生成" });
        expect(await moreBtn.count()).toBe(1);
        await moreBtn.click();
        const rowDropdown = page.locator(".workspace-project-row-dropdown");
        await rowDropdown.getByText("切到 Agent 对话").waitFor({ state: "visible" });
        const moreMenuText = await rowDropdown.innerText();
        expect(moreMenuText).toContain("在新窗口打开");
        expect(moreMenuText).toContain("重命名");
        expect(moreMenuText).toContain("创建副本");
        expect(moreMenuText).toContain("下载全部素材");
        expect(moreMenuText).toContain("导出项目");
        expect(moreMenuText).toContain("归档项目（运行中不可归档）");
        expect(moreMenuText).toContain("删除项目");
        await page.keyboard.press("Escape");
        await rowDropdown.waitFor({ state: "hidden" });

        // 10b. Right-clicking any project row opens the exact same unified project menu.
        const idleRow = sidebar.locator(".workspace-active-project-row").filter({ hasText: "分镜脚本草稿" });
        await idleRow.click({ button: "right" });
        await rowDropdown.getByText("下载全部素材").waitFor({ state: "visible" });
        const ctxMenuText = await rowDropdown.innerText();
        expect(ctxMenuText).toContain("在新窗口打开");
        expect(ctxMenuText).toContain("切到 Agent 对话");
        expect(ctxMenuText).toContain("重命名");
        expect(ctxMenuText).toContain("创建副本");
        expect(ctxMenuText).toContain("导出项目");
        expect(ctxMenuText).toContain("归档项目");
        expect(ctxMenuText).toContain("删除项目");
        await page.keyboard.press("Escape");
        await rowDropdown.waitFor({ state: "hidden" });

        await sidebar.getByRole("button", { name: "收起侧栏" }).click();
        await page.waitForFunction(() => document.querySelectorAll('[data-canvas-sidebar="open"]').length === 0);
        await page.getByRole("button", { name: "展开项目侧栏" }).waitFor({ state: "visible" });
    } finally {
        await context.close();
    }
}, 30_000);
