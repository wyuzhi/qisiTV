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
        external: ["/fonts/*"],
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
                    conversationCanvasIds: ["proj-agent", "proj-gpu", "proj-approval", "proj-idle"],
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

test("switching projects keeps the current Agent layout until the latest target history is ready", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const historyA = Promise.withResolvers<void>();
    const historyB = Promise.withResolvers<void>();
    const historyRequests: Array<string | null> = [];
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    try {
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", async (route) => {
            const id = new URL(route.request().url()).searchParams.get("canvasId");
            historyRequests.push(id);
            if (id === "proj-idle") await historyA.promise;
            if (id === "proj-gpu") await historyB.promise;
            await route.fulfill(reply({
                sessionId: null,
                turns: id === "proj-gpu" ? [{
                    turnId: "fixture-gpu-history",
                    userText: "这是目标项目里的消息",
                    reply: "已收到目标项目的创作要求。",
                    attachments: [],
                    skills: [],
                    selectedNodeIds: [],
                    toolCalls: [],
                    proposals: [],
                    createdAt: "2026-12-09T00:00:00Z",
                }] : [],
            }));
        });
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);
        await page.getByRole("heading", { name: /一起创作/ }).waitFor();
        const requestA = page.waitForRequest(req => req.url().includes("/assistant/history?") && req.url().includes("proj-idle"));
        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await requestA;
        const panel = page.locator(".canvas-assistant-panel[data-layout='page']");
        expect(await panel.getAttribute("data-launchpad")).toBe("true");
        expect(await panel.evaluate((element: HTMLElement) => element.inert)).toBe(true);
        expect(await panel.evaluate(element => getComputedStyle(element).opacity)).toBe("1");
        expect(await page.getByText("正在读取对话…").count()).toBe(0);

        const requestB = page.waitForRequest(req => req.url().includes("/assistant/history?") && req.url().includes("proj-gpu"));
        await page.getByRole("button", { name: "赛博雨夜分镜批量生成", exact: true }).click();
        await requestB;
        await panel.evaluate(element => {
            const samples: Array<{ previous: boolean; opacity: number }> = [];
            const trace = () => {
                const previous = element.getAttribute("data-launchpad") === "true";
                const opacity = Number(getComputedStyle(element).opacity);
                samples.push({ previous, opacity });
                if (previous || opacity < 1) requestAnimationFrame(trace);
                else element.setAttribute("data-fade-samples", JSON.stringify(samples));
            };
            requestAnimationFrame(trace);
        });
        historyB.resolve();
        const targetMessage = page.getByText("这是目标项目里的消息", { exact: true });
        await targetMessage.waitFor({ timeout: 8000 });
        expect(await panel.evaluate((element: HTMLElement) => element.inert)).toBe(false);
        await page.waitForFunction(() => document.querySelector("[data-fade-samples]"), null, { timeout: 3000 });
        const samples: Array<{ previous: boolean; opacity: number }> = JSON.parse((await panel.getAttribute("data-fade-samples"))!);
        expect(samples.some(sample => sample.previous && sample.opacity < 0.9)).toBe(true);
        const firstNewFrame = samples.find(sample => !sample.previous)!;
        expect(firstNewFrame.opacity).toBeLessThan(0.9);
        expect(Math.min(...samples.map(sample => sample.opacity))).toBeGreaterThan(0.5);
        expect(samples.at(-1)?.opacity).toBe(1);
        historyA.resolve();
        await page.waitForLoadState("networkidle");
        expect(await targetMessage.count()).toBe(1);
        expect(await page.getByRole("heading", { name: "分镜脚本草稿", exact: true, level: 1 }).count()).toBe(0);

        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await page.getByRole("heading", { name: "分镜脚本草稿", exact: true, level: 1 }).waitFor({ timeout: 8000 });
        expect(await panel.getAttribute("data-launchpad")).toBe("true");
        expect(await targetMessage.count()).toBe(0);
        expect(historyRequests).toEqual(["proj-idle", "proj-gpu"]);
    } finally {
        historyA.resolve();
        historyB.resolve();
        await page.close();
    }
});

test("reduced motion switches projects without animating the panel", async () => {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    try {
        await page.route("**/api/assistant/status", route => route.fulfill({ json: { code: 0, data: { available: true } } }));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill({ json: { code: 0, data: { currentSessionId: null, sessions: [] } } }));
        await page.route("**/api/assistant/history?*", route => route.fulfill({ json: { code: 0, data: { sessionId: null, turns: [] } } }));
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);
        const panel = page.locator(".canvas-assistant-panel[data-layout='page']");
        await panel.evaluate(element => {
            const animate = element.animate;
            element.animate = function (...args) {
                this.setAttribute("data-animated", "");
                return animate.apply(this, args);
            };
        });
        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await page.getByRole("heading", { name: "分镜脚本草稿", exact: true, level: 1 }).waitFor({ timeout: 5000 });
        expect(await panel.getAttribute("data-animated")).toBeNull();
        expect(await panel.evaluate(element => getComputedStyle(element).opacity)).toBe("1");
    } finally {
        await page.close();
    }
});

test("switching projects keeps the current composer until the target draft is ready", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    try {
        await page.clock.install();
        await page.addInitScript(() => {
            const getDraft = IDBObjectStore.prototype.get;
            const success = Object.getOwnPropertyDescriptor(IDBRequest.prototype, "onsuccess")!;
            IDBObjectStore.prototype.get = function (key) {
                const request = getDraft.call(this, key);
                if (!document.body.dataset.targetDraftRead && this.transaction.db.name === "beeftv-assistant-input" && String(key).endsWith(":proj-idle")) {
                    Object.defineProperty(request, "onsuccess", {
                        set(callback: EventListener) {
                            success.set!.call(request, (event: Event) => {
                                document.body.dataset.targetDraftRead = "true";
                                document.addEventListener("release-target-draft", () => callback.call(request, event), { once: true });
                            });
                        },
                    });
                }
                return request;
            };
        });
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", route => route.fulfill(reply({ sessionId: null, turns: [] })));
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);
        const composer = page.locator("[aria-label='给助手的消息']");
        await composer.fill("首页有未发送的草稿");
        await page.evaluate(() => new Promise<void>((resolve, reject) => {
            const open = indexedDB.open("beeftv-assistant-input");
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const transaction = db.transaction("drafts", "readwrite");
                const scope = localStorage.getItem("infinite-canvas:active-user-scope") || "guest";
                transaction.objectStore("drafts").put({ text: "目标项目有自己的草稿", attachments: [], skills: [] }, `${scope}:proj-idle`);
                transaction.oncomplete = () => { db.close(); resolve(); };
                transaction.onerror = () => { db.close(); reject(transaction.error); };
            };
        }));

        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await page.locator("body[data-target-draft-read]").waitFor();
        expect(await composer.textContent()).toBe("首页有未发送的草稿");
        expect(await page.locator(".canvas-assistant-panel[data-layout='page']").evaluate((element: HTMLElement) => element.inert)).toBe(true);
        const firstTargetFrame = await page.evaluate(() => new Promise<{ draft: string | null; retry: boolean }>(resolve => {
            function sample() {
                if (document.querySelector(".canvas-assistant-panel h1")?.textContent === "分镜脚本草稿") {
                    const editor = document.querySelector("[aria-label='给助手的消息']");
                    resolve({ draft: editor?.textContent ?? null, retry: document.body.textContent!.includes("重新读取草稿") });
                } else requestAnimationFrame(sample);
            }
            requestAnimationFrame(sample);
            document.dispatchEvent(new Event("release-target-draft"));
        }));
        expect(firstTargetFrame).toEqual({ draft: "目标项目有自己的草稿", retry: false });

        await composer.fill("修改后的目标项目草稿");
        await page.getByText("开始创作", { exact: true }).click();
        await page.waitForFunction(() => document.querySelector("[aria-label='给助手的消息']")?.textContent === "首页有未发送的草稿");
        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await page.waitForFunction(() => document.querySelector("[aria-label='给助手的消息']")?.textContent === "修改后的目标项目草稿");

        await page.getByText("开始创作", { exact: true }).click();
        await page.getByRole("heading", { name: /一起创作/ }).waitFor();
        await page.evaluate(() => { delete document.body.dataset.targetDraftRead; });
        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await page.locator("body[data-target-draft-read]").waitFor();
        await page.clock.fastForward(8_500);
        const retry = page.getByRole("button", { name: "重新读取草稿", exact: true });
        await retry.waitFor();
        expect(await composer.getAttribute("contenteditable")).toBe("false");
        await retry.click();
        await page.waitForFunction(() => document.querySelector("[aria-label='给助手的消息']")?.textContent === "修改后的目标项目草稿");
        await page.evaluate(() => { document.dispatchEvent(new Event("release-target-draft")); });
    } finally {
        await page.close();
    }
});

test("switching between empty projects keeps the animated prompt mounted", async () => {
    const page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    try {
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", route => route.fulfill(reply({ sessionId: null, turns: [] })));
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);
        const example = page.locator(".canvas-assistant-launchpad-example");
        await example.waitFor();
        await example.evaluate(element => element.setAttribute("data-original-example", ""));
        const panel = page.locator(".canvas-assistant-panel[data-layout='page']");
        await panel.evaluate(element => {
            const animate = element.animate;
            element.animate = function (...args) {
                const animation = animate.apply(this, args);
                if (!this.hasAttribute("data-first-fade-paused")) {
                    animation.pause();
                    animation.currentTime = 45;
                    this.setAttribute("data-first-fade-paused", "");
                }
                return animation;
            };
        });
        await page.getByRole("button", { name: "分镜脚本草稿", exact: true }).click();
        await page.locator("[data-first-fade-paused]").waitFor({ timeout: 5000 });
        expect(await panel.locator("h1").textContent()).toContain("qisiTV Agent");
        await page.getByRole("button", { name: "赛博雨夜分镜批量生成", exact: true }).click();
        await page.getByRole("heading", { name: "赛博雨夜分镜批量生成", exact: true, level: 1 }).waitFor({ timeout: 5000 });
        for (const name of ["分镜脚本草稿", "赛博雨夜分镜批量生成", "分镜脚本草稿", "赛博雨夜分镜批量生成"]) {
            await page.getByRole("button", { name, exact: true }).click();
            await page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
            expect(await example.getAttribute("data-original-example")).toBe("");
        }
    } finally {
        await page.close();
    }
});

test("the first prompt appears in the newly created project's conversation", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    const created: string[] = [];
    try {
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", route => route.fulfill(reply({ sessionId: null, turns: [] })));
        await page.route("**/api/canvas-projects/*", route => {
            const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
            if (route.request().method() === "PUT") created.push(id);
            return route.fulfill(reply({ project: { id, revision: 1 } }));
        });
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);
        const prompt = "给新项目写一段预告";
        await page.getByRole("textbox", { name: "给助手的消息" }).fill(prompt);
        await page.getByRole("button", { name: "发送", exact: true }).click();
        const sentPrompt = page.getByRole("region", { name: "对话消息" }).getByText(prompt, { exact: true });
        await sentPrompt.waitFor({ timeout: 5000 });
        const canvasId = new URL(await page.getByRole("link", { name: "在画布中打开" }).getAttribute("href") ?? "", page.url()).pathname.split("/").at(-1);
        expect(canvasId).toBeTruthy();
        expect(created).toEqual([canvasId]);
        expect(await sentPrompt.count()).toBe(1);
    } finally {
        await page.close();
    }
});

test("Agent workspace keeps a clear project header as the conversation scrolls underneath", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 820 }, reducedMotion: "reduce" });
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    try {
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", route => route.fulfill(reply({
            sessionId: null,
            turns: Array.from({ length: 16 }, (_, index) => ({
                turnId: `layout-turn-${index}`,
                userText: `项目讨论 ${index + 1}`,
                reply: `这是第 ${index + 1} 次回复。`,
                selectedNodeIds: [],
                attachments: [],
                skills: [],
                toolCalls: [],
                proposals: [],
            })),
        })));
        await page.goto(`${server.url}?route=${encodeURIComponent("/?canvasId=proj-gpu")}&agentSwitchFixture&theme=dark&macTitlebar`);
        const agentPage = page.getByRole("region", { name: "qisiTV Agent", exact: true });
        const header = agentPage.locator(".canvas-assistant-header");
        const conversation = agentPage.getByRole("region", { name: "对话消息" });
        await conversation.getByText("项目讨论 1", { exact: true }).waitFor();
        const initialTitle = await header.boundingBox();
        expect(await page.locator("#app-workspace-sidebar").evaluate(el => getComputedStyle(el).borderRightColor)).toBe("rgba(0, 0, 0, 0)");
        expect(await page.locator(".app-workspace-nav-section-heading").evaluate(el => getComputedStyle(el, "::after").content)).toBe("none");
        expect(await page.locator(".app-workspace-sidebar-footer").evaluate(el => getComputedStyle(el).borderTopWidth)).toBe("0px");
        expect(await agentPage.evaluate(el => getComputedStyle(el).borderTopLeftRadius)).toBe("12px");
        expect(await header.evaluate(el => ({
            border: getComputedStyle(el).borderBottomWidth,
            gradient: getComputedStyle(el, "::before").backgroundImage.startsWith("linear-gradient"),
        }))).toEqual({ border: "0px", gradient: true });

        const scrolled = await conversation.evaluate((log) => {
            log.scrollTop = 0;
            const firstMessage = log.querySelector(".canvas-assistant-turn")!;
            const firstY = firstMessage.getBoundingClientRect().top;
            const scrollY = Math.min(firstY - log.getBoundingClientRect().top - 12, log.scrollHeight - log.clientHeight);
            log.scrollTop = scrollY;
            return { scrollTop: log.scrollTop, firstY, afterY: firstMessage.getBoundingClientRect().top };
        });
        expect(scrolled.scrollTop).toBeGreaterThan(0);
        expect(scrolled.firstY).toBeGreaterThan(initialTitle!.y + initialTitle!.height);
        expect(scrolled.afterY).toBeLessThan(initialTitle!.y + initialTitle!.height);
        expect(await header.boundingBox()).toEqual(initialTitle);
        await header.getByRole("button", { name: "历史对话" }).click();
        await page.getByText("还没有别的对话", { exact: true }).waitFor();
        await page.keyboard.press("Escape");

        const toggle = page.locator(".app-workspace-window-sidebar-button");
        await toggle.click();
        await page.mouse.move(0, 0);
        await page.getByRole("tooltip").filter({ hasText: "历史对话" }).waitFor({ state: "hidden" });
        await page.waitForFunction(() => {
            const toggle = document.querySelector(".app-workspace-window-sidebar-button")?.getBoundingClientRect();
            const title = document.querySelector(".canvas-assistant-header h2")?.getBoundingClientRect();
            return toggle && title && title.left >= toggle.right + 8;
        }, null, { timeout: 3000 });

        await page.setViewportSize({ width: 680, height: 730 });
        await page.waitForFunction(() => {
            const panel = document.querySelector(".canvas-assistant-page-shell");
            return panel && getComputedStyle(panel).borderTopLeftRadius === "0px";
        }, null, { timeout: 3000 });
        await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth, null, { timeout: 3000 });
        expect(await header.getByRole("link", { name: "在画布中打开" }).isVisible()).toBe(true);

        await page.goto(`${server.url}?route=${encodeURIComponent("/?canvasId=proj-gpu")}&agentSwitchFixture&theme=light&macTitlebar`);
        await conversation.getByText("项目讨论 1", { exact: true }).waitFor();
        expect(await page.locator("html").evaluate(el => el.classList.contains("dark"))).toBe(false);
        expect(await header.evaluate(el => getComputedStyle(el, "::before").backgroundImage)).toContain("linear-gradient");
        expect(await header.getByRole("link", { name: "在画布中打开" }).isVisible()).toBe(true);
    } finally {
        await page.close();
    }
});

test("Agent title can rename the current project in place and stays aligned with the actions", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 820 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const savedTitles: Array<{ id: string; title: string }> = [];
    const now = new Date().toISOString();
    let project = {
        id: "proj-gpu", workspaceProjectId: "proj-gpu", title: "赛博雨夜分镜批量生成",
        nodes: [], connections: [], revision: 1, createdAt: now, updatedAt: now,
    };
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    try {
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", route => route.fulfill(reply({ sessionId: null, turns: [] })));
        await page.route(/\/api\/(canvas-projects\/proj-gpu|ops\/canvas\.document\.(patch|commit))$/, async route => {
            const request = route.request();
            if (request.method() === "GET") {
                return route.fulfill(reply({ project }));
            }
            if (request.method() === "PUT") {
                const incoming = request.postDataJSON().project;
                savedTitles.push({ id: incoming.id, title: incoming.title });
                project = { ...project, ...incoming };
                return route.fulfill(reply({ project }));
            }
            const { params } = request.postDataJSON();
            const fields = { ...params.document, ...params.fields };
            if (fields.title) savedTitles.push({ id: params.canvasId, title: fields.title });
            project = { ...project, ...fields, revision: project.revision + 1 };
            return route.fulfill(reply({ result: { ...project, canvasId: project.id, document: project } }));
        });
        await page.goto(`${server.url}?route=${encodeURIComponent("/?canvasId=proj-gpu")}&agentSwitchFixture&macTitlebar`);
        const header = page.locator(".canvas-assistant-header");
        const title = header.getByRole("button", { name: "赛博雨夜分镜批量生成", exact: true });
        const field = header.getByRole("textbox", { name: "重命名项目" });
        await title.waitFor();
        await header.evaluate(async el => {
            await Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished));
        });
        const sizing = await header.evaluate((el) => {
            const controls = [...el.querySelectorAll<HTMLElement>("button")];
            return controls.map(control => {
                const { top, height } = control.getBoundingClientRect();
                const style = getComputedStyle(control);
                return [top + height / 2, style.fontSize, style.lineHeight, style.color];
            });
        });
        expect(sizing).toHaveLength(3);
        expect(sizing.every(metrics => metrics.every((value, index) => value === sizing[0][index]))).toBe(true);

        await title.dblclick();
        expect(await field.evaluate((input: HTMLInputElement) => input.value.slice(input.selectionStart!, input.selectionEnd!))).toBe("赛博雨夜分镜批量生成");
        await field.fill("取消的名称");
        await field.press("Escape");
        expect(await title.evaluate(el => document.activeElement === el)).toBe(true);
        expect(savedTitles).toEqual([]);

        await title.dblclick();
        await field.fill("  雨夜分镜 · 版本二  ");
        await field.press("Enter");
        const renamed = header.getByRole("button", { name: "雨夜分镜 · 版本二", exact: true });
        await renamed.waitFor();
        await page.getByRole("region", { name: "项目列表" }).getByRole("button", { name: "雨夜分镜 · 版本二", exact: true }).waitFor();
        expect(await header.getByRole("link", { name: "在画布中打开" }).getAttribute("href")).toBe("/canvas/proj-gpu");
        await page.waitForFunction(() => !document.querySelector(".canvas-assistant-project-title-button")?.hasAttribute("aria-disabled"));
        expect(savedTitles).toEqual([{ id: "proj-gpu", title: "雨夜分镜 · 版本二" }]);

        await renamed.press("F2");
        await field.fill("雨夜分镜 · 最终版");
        await page.getByRole("heading", { name: "雨夜分镜 · 版本二", level: 1 }).click();
        await header.getByRole("button", { name: "雨夜分镜 · 最终版", exact: true }).waitFor();
        await page.waitForFunction(() => !document.querySelector(".canvas-assistant-project-title-button")?.hasAttribute("aria-disabled"));
        expect(savedTitles.at(-1)).toEqual({ id: "proj-gpu", title: "雨夜分镜 · 最终版" });
    } finally {
        await page.close();
    }
});

test("Plan A: canvas-only project opens directly in canvas from home, while Agent project shows visible open-canvas label and opens canvas on second click", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const reply = (data: unknown) => ({ json: { code: 0, data } });
    try {
        await page.route("**/api/assistant/status", route => route.fulfill(reply({ available: true })));
        await page.route("**/api/assistant/sessions?*", route => route.fulfill(reply({ currentSessionId: null, sessions: [] })));
        await page.route("**/api/assistant/history?*", route => route.fulfill(reply({ sessionId: null, turns: [] })));
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);

        // 1. Clicking a project with no Agent conversation from "/" navigates straight to /canvas/<id>.
        await page.getByRole("button", { name: "未命名画布项目", exact: true }).click();
        await page.locator('[data-testid="canvas-stage"][data-canvas-id="proj-canvas-only"]').waitFor({ timeout: 5000 });

        // Return to "/" and click a project that HAS Agent conversation history -> stays on /?canvasId=proj-gpu with visible label.
        await page.goto(`${server.url}?route=/&agentSwitchFixture`);
        await page.getByRole("heading", { name: /一起创作/ }).waitFor();
        await page.getByRole("button", { name: "赛博雨夜分镜批量生成", exact: true }).click();
        const openCanvasLink = page.locator(".canvas-assistant-header").getByRole("link", { name: "在画布中打开" });
        await openCanvasLink.waitFor({ timeout: 5000 });
        const labelMetrics = await openCanvasLink.locator(".canvas-assistant-open-canvas-label").evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return { width: rect.width, opacity: Number(style.opacity) };
        });
        expect(labelMetrics.width).toBeGreaterThan(40);
        expect(labelMetrics.opacity).toBe(1);

        // 2. Clicking the already-selected Agent project a second time enters its canvas directly.
        await page.getByRole("region", { name: "项目列表" }).getByRole("button", { name: "赛博雨夜分镜批量生成", exact: true }).click();
        await page.locator('[data-testid="canvas-stage"][data-canvas-id="proj-gpu"]').waitFor({ timeout: 5000 });
    } finally {
        await page.close();
    }
});

test("canvas controls stay reachable as the project sidebar and version history share the window", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(4000);
    try {
        await page.route("**/api/canvas-projects/*/history", route => route.fulfill({
            json: { code: 0, data: { snapshots: [], currentRevision: 1 } },
        }));
        await page.goto(`${server.url}?route=/canvas/proj-agent&responsiveCanvasFixture&macTitlebar`);
        const sidebarToggle = page.locator(".app-workspace-window-sidebar-button");
        const versionsToggle = page.getByRole("button", { name: "版本记录", exact: true });
        const dockedVersions = page.locator(".canvas-version-sidebar");
        const editor = page.locator("[data-canvas-editor]");
        const layout = () => editor.evaluate(element => {
            const rect = (selector: string) => element.querySelector(selector)!.getBoundingClientRect();
            const stage = element.getBoundingClientRect();
            const auxiliary = rect(".canvas-libtv-overlay-toolbar button");
            const primary = rect(".canvas-main-toolbar button");
            const title = rect(".canvas-topbar-project-cluster");
            const tools = [...element.querySelectorAll(".canvas-topbar-local-cluster, .canvas-topbar-tools-cluster")]
                .find(cluster => getComputedStyle(cluster).display !== "none")!.getBoundingClientRect();
            const follow = rect(".canvas-agent-follow-hud");
            const outline = rect(".canvas-outline-trigger, .canvas-outline-dock button");
            const minimap = rect(".canvas-minimap");
            const isReachable = (button: DOMRect) => {
                const hit = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
                return Boolean(hit?.closest(".canvas-libtv-overlay-toolbar, .canvas-main-toolbar"));
            };
            return {
                width: stage.width,
                sideBySide: auxiliary.right < primary.left,
                stacked: auxiliary.bottom < primary.top,
                controlsInside: [auxiliary, primary, follow, outline].every(box => box.left >= stage.left && box.right <= stage.right),
                toolbarsSeparated: title.right <= tools.left,
                hudSeparated: outline.bottom <= follow.top || follow.bottom <= outline.top || outline.right <= follow.left,
                minimapSeparated: minimap.bottom <= auxiliary.top,
                bothReachable: isReachable(auxiliary) && isReachable(primary),
            };
        });

        expect(await layout()).toMatchObject({ sideBySide: true, controlsInside: true, toolbarsSeparated: true });
        await versionsToggle.click();
        await dockedVersions.waitFor({ timeout: 4000 });
        expect(await layout()).toMatchObject({ sideBySide: true, bothReachable: true });
        await sidebarToggle.click();
        await page.locator('[data-canvas-sidebar="open"]').waitFor();
        expect(await layout()).toMatchObject({
            stacked: true, controlsInside: true, toolbarsSeparated: true, hudSeparated: true, minimapSeparated: true, bothReachable: true,
        });
        await dockedVersions.getByRole("tab", { name: /已保存版本/ }).press("ArrowRight");
        await page.setViewportSize({ width: 1120, height: 740 });
        await dockedVersions.waitFor({ state: "hidden", timeout: 4000 });
        const drawer = page.getByRole("dialog", { name: "版本记录" });
        await drawer.waitFor({ timeout: 4000 });
        expect(await drawer.getByRole("tab", { name: /本机草稿/ }).getAttribute("aria-selected")).toBe("true");
        expect((await layout()).width).toBeGreaterThan(800);
        await page.setViewportSize({ width: 1440, height: 900 });
        await dockedVersions.waitFor({ timeout: 4000 });
        expect(await dockedVersions.getByRole("tab", { name: /本机草稿/ }).getAttribute("aria-selected")).toBe("true");
        await page.getByRole("button", { name: "关闭版本记录" }).click();
        await dockedVersions.waitFor({ state: "hidden" });
        expect(await layout()).toMatchObject({ sideBySide: true, bothReachable: true });
        await sidebarToggle.click();
        await page.locator('[data-canvas-sidebar="open"]').waitFor({ state: "hidden" });
        await page.setViewportSize({ width: 700, height: 650 });
        expect(await layout()).toMatchObject({
            stacked: true, controlsInside: true, toolbarsSeparated: true, hudSeparated: true, minimapSeparated: true, bothReachable: true,
        });
        await versionsToggle.click();
        await drawer.waitFor();
        await drawer.getByRole("button", { name: "关闭版本记录" }).click();
        await drawer.waitFor({ state: "hidden" });
    } finally {
        await page.close();
    }
});

test("mac workspace and canvas share a stationary sidebar toggle without a full-width title strip", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
        await page.goto(`${server.url}?route=/canvas/proj-agent&theme=dark&macTitlebar`, { waitUntil: "networkidle" });
        const toggle = page.locator(".app-workspace-window-sidebar-button");
        await toggle.waitFor();
        const control = await toggle.elementHandle();
        const position = await toggle.boundingBox();
        expect(await toggle.locator(".canvas-topbar-sidebar-toggle-badge").innerText()).toBe("2");
        expect(await page.getByRole("button", { name: "展开项目侧栏" }).count()).toBe(0);
        const projectToolbar = page.locator(".canvas-topbar-project-cluster");
        const toolbarPosition = await projectToolbar.boundingBox();
        expect(toolbarPosition!.x).toBeGreaterThan(position!.x + position!.width);
        const canvasBrand = projectToolbar.getByRole("link", { name: "qisiTV首页" });
        await canvasBrand.waitFor({ timeout: 3000 });
        const canvasBrandPosition = await canvasBrand.boundingBox();
        expect(canvasBrandPosition!.x).toBeGreaterThan(position!.x + position!.width);

        await toggle.click();
        const brand = page.locator(".app-workspace-brand-wordmark");
        await brand.waitFor();
        expect(await canvasBrand.count()).toBe(0);
        const brandPosition = await brand.boundingBox();
        expect(await toggle.boundingBox()).toEqual(position);
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");
        expect(await page.locator(".app-workspace-sidebar-collapse-button").isVisible()).toBe(false);
        expect(await control!.evaluate((button) => button.isConnected)).toBe(true);

        await page.getByRole("link", { name: "qisiTV首页" }).click();
        await page.getByTestId("studio-route").waitFor();
        expect(await toggle.boundingBox()).toEqual(position);
        expect(await brand.boundingBox()).toEqual(brandPosition);
        expect(await control!.evaluate((button) => button.isConnected)).toBe(true);
        const top = await page.locator(".app-workspace-main-row").boundingBox();
        const titlebar = await page.locator(".app-workspace-window-bar").boundingBox();
        expect(top!.y).toBe(titlebar!.y);
        expect(top!.width).toBeGreaterThan(titlebar!.width);
    } finally {
        await page.close();
    }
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

        // 1a. Local save status stays completely hidden while saved/saving, and surfaces red "保存失败" only on error.
        expect(await page.locator('button[aria-label^="画布保存状态"]').count()).toBe(0);
        expect(await page.locator(".canvas-topbar-project-cluster").innerText()).not.toContain("已保存在本地");
        await page.evaluate(() => {
            (window as unknown as { __setSyncProgress?: (id: string, patch: Record<string, unknown> | null) => void })
                .__setSyncProgress?.("proj-agent", { phase: "saving", message: "正在保存" });
        });
        expect(await page.locator('button[aria-label^="画布保存状态"]').count()).toBe(0);
        await page.evaluate(() => {
            (window as unknown as { __setSyncProgress?: (id: string, patch: Record<string, unknown> | null) => void })
                .__setSyncProgress?.("proj-agent", { phase: "error", message: "保存没有完成，修改仍保留在本机。" });
        });
        const saveErrBtn = page.getByRole("button", { name: "画布保存状态：保存失败" });
        await saveErrBtn.waitFor({ state: "visible" });
        await saveErrBtn.click();
        await page.getByRole("button", { name: "重试保存" }).waitFor({ state: "visible" });
        await page.getByRole("button", { name: "下载当前内容" }).waitFor({ state: "visible" });
        await page.getByRole("button", { name: "导出整个项目" }).waitFor({ state: "visible" });
        await page.evaluate(() => {
            (window as unknown as { __setSyncProgress?: (id: string, patch: Record<string, unknown> | null) => void })
                .__setSyncProgress?.("proj-agent", { phase: "done", message: "画布已保存" });
        });
        await saveErrBtn.waitFor({ state: "detached" });
        // Re-entering error after auto-recovery must show the button without auto-popping the old popover.
        await page.evaluate(() => {
            (window as unknown as { __setSyncProgress?: (id: string, patch: Record<string, unknown> | null) => void })
                .__setSyncProgress?.("proj-agent", { phase: "error", message: "保存没有完成，修改仍保留在本机。" });
        });
        await saveErrBtn.waitFor({ state: "visible" });
        expect(await page.getByRole("button", { name: "重试保存" }).count()).toBe(0);
        await page.evaluate(() => {
            (window as unknown as { __setSyncProgress?: (id: string, patch: Record<string, unknown> | null) => void })
                .__setSyncProgress?.("proj-agent", { phase: "done", message: "画布已保存" });
        });
        await saveErrBtn.waitFor({ state: "detached" });

        // 1b. Clicking the top-left title edits inline directly (Antigravity-style, no dropdown menu).
        // Unchanged click-away must be a strict no-op, Escape cancels cleanly, and Enter commits once.
        expect(await page.locator('button[aria-label="打开项目菜单"]').count()).toBe(0);
        const titleTrigger = page.locator("button.canvas-topbar-title-trigger");
        await titleTrigger.click();
        expect(await page.locator(".canvas-topbar-project-menu-panel").count()).toBe(0);
        const titleInput = page.getByRole("textbox", { name: "画布名称" });
        await titleInput.waitFor({ state: "visible" });
        await page.getByTestId("active-canvas-heading").click();
        await titleTrigger.waitFor({ state: "visible" });
        expect(await page.evaluate(() => (window as unknown as { __renameCalls?: unknown[] }).__renameCalls ?? [])).toEqual([]);

        await titleTrigger.click();
        await titleInput.waitFor({ state: "visible" });
        await titleInput.fill("取消修改标题");
        await titleInput.press("Escape");
        await titleTrigger.waitFor({ state: "visible" });
        expect(await titleTrigger.innerText()).toContain("短剧分镜主项目");
        expect(await page.evaluate(() => (window as unknown as { __renameCalls?: unknown[] }).__renameCalls ?? [])).toEqual([]);

        await titleTrigger.click();
        await titleInput.waitFor({ state: "visible" });
        await titleInput.fill("短剧分镜主项目-已改名");
        await titleInput.press("Enter");
        await page.waitForFunction(() => document.querySelector("button.canvas-topbar-title-trigger")?.textContent?.includes("短剧分镜主项目-已改名"));
        expect(await page.evaluate(() => (window as unknown as { __renameCalls?: unknown[] }).__renameCalls ?? [])).toEqual([
            { id: "proj-agent", title: "短剧分镜主项目-已改名" },
        ]);

        // 2. Click toggle button to pin left multi-project rail open inside canvas (real .app-user-workspace without .app-product-workspace).
        await toggleBtn.click();
        const sidebar = page.locator('[data-canvas-sidebar="open"]');
        await sidebar.waitFor({ state: "visible" });
        await page.waitForFunction(() => document.getElementById("app-workspace-sidebar")?.getBoundingClientRect().width === 240);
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
        const archiveBtn = sidebar.getByRole("button", { name: "归档画布 赛博雨夜分镜批量生成" });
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
        expect(moreMenuText).toContain("导出画布");
        expect(moreMenuText).toContain("归档画布（运行中不可归档）");
        expect(moreMenuText).toContain("删除画布");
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
        expect(ctxMenuText).toContain("导出画布");
        expect(ctxMenuText).toContain("归档画布");
        expect(ctxMenuText).toContain("删除画布");
        await page.keyboard.press("Escape");
        await rowDropdown.waitFor({ state: "hidden" });

        await sidebar.getByRole("button", { name: "收起侧栏" }).click();
        await page.waitForFunction(() => document.querySelectorAll('[data-canvas-sidebar="open"]').length === 0);
        await page.getByRole("button", { name: "展开项目侧栏" }).waitFor({ state: "visible" });
    } finally {
        await context.close();
    }
}, 30_000);
