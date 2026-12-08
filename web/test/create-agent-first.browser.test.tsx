import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { createModelChannel, defaultConfig } from "@/stores/use-config-store";
import { verifyConversationComposerLayout } from "./fixtures/assistant-composer-layout";
import { compileAppStyles } from "./helpers/app-styles";

async function waitForMenuBelow(page: Page, trigger: Locator, menu: Locator) {
    await menu.waitFor();
    await page.waitForFunction(({ button, popup }) =>
        popup.getBoundingClientRect().top >= button.getBoundingClientRect().bottom - 1,
    { button: await trigger.elementHandle(), popup: await menu.elementHandle() });
}

const COMMERCIAL_SKILLS = [
    {
        skillId: "viral-video-clone",
        versionId: "v-viral-1",
        contentHash: "a".repeat(64),
        skillName: "爆款视频复刻",
        version: "1.0.0",
        status: 1,
        isAdded: true,
    },
    {
        skillId: "product-multilingual-ugc",
        versionId: "v-ugc-1",
        contentHash: "b".repeat(64),
        skillName: "产品图多语种 UGC 带货",
        description: "用产品素材制作多语种带货内容。",
        tag: "ecommerce",
        version: "1.0.0",
        status: 1,
        isAdded: true,
    },
    {
        skillId: "talking-head-auto-edit",
        versionId: "v-talking-1",
        contentHash: "c".repeat(64),
        skillName: "口播视频自动精剪包装",
        version: "1.0.0",
        status: 1,
        isAdded: true,
    },
    {
        skillId: "beeftv-drama-precheck",
        versionId: "v-drama-precheck-1",
        contentHash: "d".repeat(64),
        skillName: "微短剧过审与精品预检",
        version: "1.0.0",
        status: 1,
        isAdded: true,
    },
];

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let createdCanvases: { id: string; title: string }[] = [];
let storedCanvases = new Map<string, Record<string, unknown>>();
let chatRequests: { canvasId: string; message: string; skills: { skillId: string }[]; references?: { kind: string; id: string }[] }[] = [];
let createdMandates: { canvasId: string; maxAmountCny: number }[] = [];
let legacyConversationRequests: string[] = [];
let turnsByCanvas = new Map<string, Record<string, unknown>[]>();
let skillsAddedRequests = 0;
let skillsDelayMs = 0;
let installedSkills = COMMERCIAL_SKILLS;
let legacyRecords: unknown[] = [];
let historyDelayMs = 40;
let canvasCreateDelayMs = 0;

beforeAll(async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/create-agent-first-harness.tsx"],
        target: "browser",
        external: ["/fonts/cormorant-garamond/*", "/fonts/noto-sans-sc/*"],
        define: {
            "import.meta.env": "globalThis.qisitvTestEnv",
            "process.env.NODE_ENV": '"production"',
        },
        plugins: [
            {
                name: "test-source",
                setup(builder) {
                    builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
                    builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
                    builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
                },
            },
        ],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await compileAppStyles(
        await Promise.all(build.outputs.filter((output) => output.path.endsWith(".css")).map((output) => output.text())),
    );
    const ok = (data: unknown) => Response.json({ code: 0, data });

    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const { pathname } = url;
            if (pathname === "/harness.js") return new Response(js, { headers: { "content-type": "application/javascript" } });
            if (pathname === "/harness.css") return new Response(css, { headers: { "content-type": "text/css" } });
            if (pathname === "/fonts/cormorant-garamond/cormorant-garamond-latin-500-normal.woff2"
                || pathname === "/fonts/cormorant-garamond/cormorant-garamond-latin-500-italic.woff2"
                || pathname === "/fonts/noto-sans-sc/noto-sans-sc-200-title.woff2") {
                const font = Bun.file(new URL(`../public${pathname}`, import.meta.url));
                return new Response(font, { headers: { "content-type": "font/woff2" } });
            }
            if (pathname.startsWith("/api/creation-conversations")) {
                legacyConversationRequests.push(`${req.method} ${pathname}`);
                return ok({ conversations: legacyRecords, deletedIds: [] });
            }
            if (pathname === "/api/skills/added") {
                skillsAddedRequests += 1;
                if (skillsDelayMs > 0) await Bun.sleep(skillsDelayMs);
                return ok({ skills: installedSkills });
            }
            if (pathname === "/api/canvas-projects" && req.method === "GET") {
                return ok({ projects: [...storedCanvases.values()] });
            }
            if (pathname.startsWith("/api/canvas-projects/") && req.method === "PUT") {
                if (canvasCreateDelayMs > 0) await Bun.sleep(canvasCreateDelayMs);
                const id = decodeURIComponent(pathname.slice("/api/canvas-projects/".length));
                const body = (await req.json()) as { project: Record<string, unknown> };
                const now = new Date().toISOString();
                const saved = { ...body.project, id, revision: 1, updatedAt: now };
                storedCanvases.set(id, saved);
                createdCanvases.push({ id, title: String(body.project?.title || "") });
                return ok({ project: { id, revision: 1, updatedAt: now } });
            }
            if (pathname.startsWith("/api/canvas-projects/") && req.method === "GET" && !pathname.slice("/api/canvas-projects/".length).includes("/")) {
                const id = decodeURIComponent(pathname.slice("/api/canvas-projects/".length));
                const project = storedCanvases.get(id);
                if (!project) return Response.json({ code: 404 }, { status: 404 });
                return ok({ project });
            }
            if (pathname === "/api/assistant/ui-session") {
                return ok({ token: "synthetic-only", expiresAt: new Date(Date.now() + 1800_000).toISOString() });
            }
            if (pathname === "/api/assistant/status") {
                return ok({ available: true });
            }
            if (pathname === "/api/assistant/sessions" && req.method === "POST") {
                const body = (await req.json()) as { canvasId?: string };
                const cid = body.canvasId || "default";
                return ok({ sessionId: `sess-${cid}` });
            }
            if (pathname === "/api/assistant/sessions" && req.method === "GET") {
                const cid = url.searchParams.get("canvasId") || "";
                const hasTurns = (turnsByCanvas.get(cid) || []).length > 0;
                return ok({
                    currentSessionId: hasTurns ? `sess-${cid}` : null,
                    sessions: hasTurns ? [{ sessionId: `sess-${cid}`, title: "当前创作对话", updatedAt: new Date().toISOString(), turnCount: 1 }] : [],
                });
            }
            if (pathname === "/api/assistant/history") {
                if (historyDelayMs > 0) await Bun.sleep(historyDelayMs);
                const cid = url.searchParams.get("canvasId") || "";
                const turns = turnsByCanvas.get(cid) || [];
                return ok({
                    sessionId: turns.length ? `sess-${cid}` : null,
                    turns,
                    active: null,
                });
            }
            if (pathname === "/api/assistant/mandates" && req.method === "POST") {
                const body = (await req.json()) as { canvasId: string; maxAmountCny: number; maxUnquotedCount?: number };
                createdMandates.push({ canvasId: body.canvasId, maxAmountCny: body.maxAmountCny });
                return ok({
                    mandate: {
                        id: `mandate-${createdMandates.length}`,
                        canvasId: body.canvasId,
                        status: "active",
                        maxAmountCny: body.maxAmountCny,
                        spentAmountCny: 0,
                        reservedAmountCny: 0,
                        remainingCny: body.maxAmountCny,
                        maxUnquotedCount: body.maxUnquotedCount || 0,
                        usedUnquotedCount: 0,
                        allowedKinds: ["image", "video", "audio"],
                        approvedBy: "ui",
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                    },
                });
            }
            if (pathname === "/api/assistant/mandates") {
                return ok({ activeMandate: null });
            }
            if (pathname === "/api/assistant/continuations") {
                return ok([]);
            }
            if (pathname === "/api/assistant/turns" && req.method === "POST") {
                const body = (await req.json()) as { canvasId: string; message: string; requestId?: string; skills?: { skillId: string }[]; references?: { kind: string; id: string }[] };
                chatRequests.push({
                    canvasId: body.canvasId,
                    message: body.message,
                    skills: body.skills || [],
                    references: body.references,
                });
                const reply = `已收到创作需求：${body.message}`;
                const sessionId = `sess-${body.canvasId}`;
                const turn = {
                    turnId: `turn-${chatRequests.length}`,
                    requestId: body.requestId,
                    userText: body.message,
                    selectedNodeIds: [],
                    reply,
                    toolCalls: [],
                    reasoning: [],
                    change: null,
                    proposals: [],
                    scriptProposals: [],
                    outputs: [],
                    plan: null,
                    error: null,
                    cancelled: false,
                    supplements: [],
                    attachments: [],
                    skills: body.skills || [],
                    createdAt: new Date().toISOString(),
                };
                turnsByCanvas.set(body.canvasId, [...(turnsByCanvas.get(body.canvasId) || []), turn]);
                return ok({
                    admitted: true,
                    sessionId,
                    turnId: turn.turnId,
                    requestId: body.requestId,
                    status: "settled",
                    record: { type: "turn_end", turnId: turn.turnId, requestId: body.requestId, sessionId, reply, toolCalls: [], error: null, cancelled: false, skills: body.skills || [] },
                });
            }
            if (pathname.startsWith("/api/")) return ok({});
            const testEnv = {
                DEV: false, PROD: true, MODE: "production",
                VITE_CANVAS_LOCAL_MODE: "true", VITE_CANVAS_BACKEND_URL: "/api",
                VITE_QISITV_BROWSER_ONLY: url.searchParams.get("workspace") === "browser" ? "1" : "0",
            };
            const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/harness.css"></head><body class="app-product-overlays"><script>globalThis.qisitvTestEnv=${JSON.stringify(testEnv)}</script><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`;
            return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        },
    });

    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(
        (candidate): candidate is string => Boolean(candidate && existsSync(candidate)),
    );
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);

beforeEach(() => {
    createdCanvases = [];
    storedCanvases = new Map();
    chatRequests = [];
    createdMandates = [];
    legacyConversationRequests = [];
    turnsByCanvas = new Map();
    skillsAddedRequests = 0;
    skillsDelayMs = 0;
    installedSkills = COMMERCIAL_SKILLS;
    legacyRecords = [];
    historyDelayMs = 40;
    canvasCreateDelayMs = 0;
});

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
});
test("anonymous browser creation links offer the local engine before mounting an assistant", async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const apiPaths: string[] = [];
    const downloads: string[] = [];
    page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/")) apiPaths.push(path);
    });
    page.on("download", download => downloads.push(download.suggestedFilename()));
    try {
        for (const target of ["create", "launch?skill=viral-video-clone"]) {
            const separator = target.includes("?") ? "&" : "?";
            await page.goto(`${server.url}${target}${separator}workspace=browser`);
            await page.getByRole("heading", { name: "使用内置创作助手时连接本机引擎" }).waitFor();
            expect(await page.getByRole("link", { name: "设置本机引擎" }).getAttribute("href")).toBe("/engine");
            await page.getByRole("link", { name: "返回项目" }).click();
            await page.getByTestId("project-target").waitFor();
        }
        expect(apiPaths).toEqual([]);
        expect(downloads).toEqual([]);
        expect(chatRequests).toEqual([]);
    } finally {
        await page.close();
    }
});

test("launchpad types and erases examples without entering them into the draft", async () => {
    const page = await browser.newPage({ viewport: { width: 960, height: 720 }, reducedMotion: "no-preference" });
    try {
        await page.clock.install();
        await page.goto(`${server.url}create`);
        const editor = page.getByRole("textbox", { name: "给助手的消息", exact: true });
        await page.locator('[role="textbox"][contenteditable="true"]').waitFor();
        const example = page.locator(".canvas-assistant-launchpad-example");
        expect(await example.count()).toBe(1);

        const samples: string[] = [];
        for (let sample = 0; sample < 34; sample += 1) {
            samples.push(await example.textContent() || "");
            await page.clock.runFor(210);
        }
        expect(samples).toContain("用 Wan 3.0");
        expect(samples).toContain("用 Wan 3.0 做一支咖啡品牌广告");
        expect(samples.some((text, index) => index > 0 && text.length > 0 && text.length < samples[index - 1].length)).toBe(true);
        expect(samples.some(text => text.startsWith("用 MiniMax H3"))).toBe(true);
        expect(await editor.textContent()).toBe("");
        expect(await page.getByRole("button", { name: "发送", exact: true }).isDisabled()).toBe(true);

        await editor.focus();
        expect(await example.count()).toBe(0);
        const hint = page.getByText("描述你的想法，输入 @ 引用素材，/ 选择技能", { exact: true });
        expect(await hint.isVisible()).toBe(true);
        await editor.fill("自己的草稿");
        await editor.blur();
        await page.clock.runFor(1200);
        expect(await editor.textContent()).toBe("自己的草稿");
        expect(await example.count()).toBe(0);
        await editor.fill("");
        await editor.blur();
        await example.waitFor();

        await page.emulateMedia({ reducedMotion: "reduce" });
        await hint.waitFor();
        expect(await example.count()).toBe(0);
        expect(createdCanvases).toHaveLength(0);
        expect(chatRequests).toHaveLength(0);
    } finally {
        await page.close();
    }
}, 15000);

test("unmatched slash search keeps Enter from dispatching the draft", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(`${server.url}create`);
        const editor = page.getByRole("textbox", { name: "给助手的消息" });
        await editor.click();
        await page.keyboard.type("/zzreview", { delay: 20 });
        await page.getByRole("listbox", { name: "快捷选择技能" })
            .getByText(/没有找到匹配/).waitFor();
        const unexpectedCreate = page.waitForRequest(
            request => request.method() === "PUT" && request.url().includes("/api/canvas-projects/"),
            { timeout: 300 },
        ).then(() => true, () => false);
        await editor.press("Enter");
        expect(await unexpectedCreate).toBe(false);
        expect(await editor.innerText()).toBe("/zzreview");
        expect(createdCanvases).toEqual([]);
        expect(chatRequests).toEqual([]);
    } finally {
        await page.close();
    }
});

test("launchpad templates preserve written drafts and distinguish manually added skills", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    try {
        await page.goto(`${server.url}create?composerPreview=1`);
        const editor = page.getByRole("textbox", { name: "给助手的消息" });
        await editor.fill("我的原创草稿");
        await editor.press("End");
        await page.keyboard.type(" /产品图", { delay: 20 });
        await page.getByRole("option", { name: /产品图多语种/ }).waitFor();
        await editor.press("Enter");
        const manual = page.getByRole("button", { name: "移除技能 产品图多语种 UGC 带货" });
        await manual.waitFor();
        await page.getByRole("button", { name: "爆款视频复刻", exact: true }).click();
        await page.getByRole("dialog", { name: "应用创作模板" }).getByRole("button", { name: /^取\s*消$/ }).click({ timeout: 3000 });
        expect(await editor.innerText()).not.toContain("请使用爆款视频复刻工作流");
        await page.getByRole("button", { name: "爆款视频复刻", exact: true }).click();
        await page.getByRole("button", { name: "保留原文并追加", exact: true }).click({ timeout: 3000 });
        expect(await editor.innerText()).toContain("我的原创草稿");
        expect(await editor.innerText()).toContain("请使用爆款视频复刻工作流");
        const automatic = page.getByRole("button", { name: "移除技能 爆款视频复刻" });
        await automatic.waitFor();
        await manual.waitFor();
        await page.waitForFunction(() => new Promise<boolean>(resolve => {
            const open = indexedDB.open("beeftv-assistant-input");
            open.onsuccess = () => {
                const read = open.result.transaction("drafts").objectStore("drafts").getAll();
                read.onsuccess = () => { open.result.close(); resolve(read.result.some((entry) => entry.automaticSkillId === "viral-video-clone")); };
            };
        }), undefined, { timeout: 3000 });
        await page.reload();
        await automatic.waitFor();
        await page.getByRole("button", { name: "导演风格", exact: true }).click();
        await page.getByRole("menuitem", { name: /电影实拍动作/ }).click();
        await automatic.waitFor({ state: "hidden" });
        await manual.waitFor();
        expect(await editor.innerText()).toContain("我的原创草稿");
        expect(await editor.innerText()).toContain("电影级实拍动作");
        expect(await editor.innerText()).not.toContain("请使用爆款视频复刻工作流");
        await editor.fill("确认替换的测试草稿");
        await page.getByRole("button", { name: "爆款视频复刻", exact: true }).click();
        await page.getByRole("button", { name: "替换草稿", exact: true }).click();
        expect(await editor.innerText()).not.toContain("确认替换的测试草稿");
        expect(await editor.innerText()).toContain("请使用爆款视频复刻工作流");
        await manual.waitFor();
    } finally {
        await page.close();
    }
});

test("launchpad keyboard dismissal restores focus and short windows scroll within the budget menu", async () => {
    const page = await browser.newPage({ viewport: { width: 1024, height: 520 }, reducedMotion: "reduce" });
    try {
        await page.goto(`${server.url}create`);
        const execution = page.getByRole("button", { name: "执行模式", exact: true });
        await execution.click();
        await page.getByRole("button", { name: /预算内自动执行/ }).click();
        const menu = page.getByRole("group", { name: "执行模式", exact: true });
        expect(await menu.evaluate(element => {
            const bounds = element.getBoundingClientRect();
            return bounds.bottom <= window.innerHeight && element.scrollHeight > element.clientHeight;
        })).toBe(true);
        await menu.getByRole("spinbutton").focus();
        await page.keyboard.press("Escape");
        expect(await execution.getAttribute("aria-expanded")).toBe("false");
        expect(await execution.evaluate(element => element === document.activeElement)).toBe(true);
        const style = page.getByRole("button", { name: "导演风格", exact: true });
        await style.click();
        await page.getByRole("menuitem").first().focus();
        await page.keyboard.press("Escape");
        expect(await style.getAttribute("aria-expanded")).toBe("false");
        expect(await style.evaluate(element => element === document.activeElement)).toBe(true);
    } finally {
        await page.close();
    }
});

test("creation menus stay aligned from their first visible frame", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 840 }, reducedMotion: "no-preference" });
    try {
        const model = "deepseek-v4.1-flash";
        const config = {
            ...defaultConfig,
            assistantModel: `beeftv::${model}`,
            channels: [createModelChannel({
                id: "beeftv", enabled: true, models: [model],
                modelProfiles: [{ model, capability: "text", protocol: "chat-completion" }],
            })],
        };
        await page.route("**/api/workspace/model-config", route => route.fulfill({ json: { code: 0, data: { config, revision: 1 } } }));
        await page.goto(`${server.url}create?composerPreview=1`);
        const menus = [
            { trigger: page.getByRole("button", { name: "执行模式", exact: true }), selector: ".ant-popover:has([aria-label='执行模式'])", edge: "left" as const },
            { trigger: page.getByRole("button", { name: "添加素材或技能", exact: true }), selector: ".ant-dropdown:has([role='menu'])", edge: "left" as const },
            { trigger: page.getByRole("button", { name: "模型与思考强度", exact: true }), selector: ".ant-popover:has(.canvas-assistant-model-effort-menu)", edge: "right" as const },
        ];
        for (const width of [1440, 390, 280]) {
            await page.setViewportSize({ width, height: 840 });
            for (const { trigger, selector, edge } of menus) {
                await page.waitForFunction(button => !button.matches(":disabled"), await trigger.elementHandle(), { timeout: 3000 });
                const frames = await trigger.evaluate(async (button, { selector, edge }) => {
                    const frames: { x: number; right: number; gap: number; opacity: number; dx: number; transform: string }[] = [];
                    (button as HTMLElement).click();
                    const until = performance.now() + 480;
                    while (performance.now() < until) {
                        await new Promise(requestAnimationFrame);
                        const popup = document.querySelector(selector);
                        if (!popup) continue;
                        const { display, opacity, transform } = getComputedStyle(popup);
                        const box = popup.getBoundingClientRect();
                        if (display === "none" || Number(opacity) <= 0 || box.right < 0) continue;
                        const anchor = button.getBoundingClientRect();
                        frames.push({ x: box.left, right: box.right, gap: box.top - anchor.bottom, opacity: Number(opacity), dx: box[edge] - anchor[edge], transform });
                    }
                    return frames;
                }, { selector, edge });
                expect(frames.some(frame => frame.opacity < 0.99)).toBe(true);
                expect(frames.every(frame => frame.x >= -1 && frame.right <= width + 1)).toBe(true);
                const settled = frames.at(-1)!;
                const drift = Math.max(...frames.map(frame => Math.max(Math.abs(frame.x - settled.x), Math.abs(frame.right - settled.right))));
                expect(drift).toBeLessThanOrEqual(0.05);
                expect(frames.every(frame => Math.abs(frame.dx) <= 0.05 && Math.abs(frame.gap - 4) <= 0.05)).toBe(true);
                expect(frames.every(frame => frame.transform === "none")).toBe(true);
                const popup = page.locator(selector);
                if (edge === "right") {
                    const effort = (await popup.boundingBox())!;
                    await popup.getByRole("button", { name: "选择模型", exact: true }).click();
                    await popup.getByRole("group", { name: "可用模型" }).waitFor();
                    const list = (await popup.boundingBox())!;
                    expect({ x: list.x, y: list.y, width: list.width }).toEqual({ x: effort.x, y: effort.y, width: effort.width });
                }
                await trigger.click();
                await popup.waitFor({ state: "hidden", timeout: 2000 });
            }
        }
    } finally {
        await page.close();
    }
}, 15000);

test("/create 首页渲染极简 Agent 启动台、单行工作流胶囊与导演风格菜单，点击后自动填充提示词并挂载技能", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => { pageErrors.push(error.message); console.error("[pageerror]", error); });
    page.on("console", (msg) => { if (msg.type() === "error") console.error("[console.error]", msg.text()); });

    await page.goto(`${server.url}create?theme=dark`);
    const heading = page.getByRole("heading", { name: "和 qisiTV Agent 一起创作", exact: true });
    await heading.waitFor({ timeout: 10000 });
    const wave = page.locator("canvas.canvas-assistant-launchpad-wave");
    await wave.waitFor();
    const sampleWave = () => wave.evaluate(async (element) => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const sample = document.createElement("canvas");
        sample.width = 96;
        sample.height = 64;
        const context = sample.getContext("2d")!;
        context.drawImage(element as HTMLCanvasElement, 0, 0, sample.width, sample.height);
        return sample.toDataURL();
    });
    const firstWaveFrame = await sampleWave();
    expect(await sampleWave()).not.toBe(firstWaveFrame);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const staticWaveFrame = await sampleWave();
    expect(await sampleWave()).toBe(staticWaveFrame);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const shell = page.locator('.canvas-assistant-composer[data-studio-launchpad="true"]');
    const editor = page.getByRole("textbox", { name: "给助手的消息", exact: true });
    await editor.click();
    await shell.locator(".canvas-assistant-input:focus-within").waitFor();
    const focusBorder = await shell.evaluate(async (element) => {
        await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
        return getComputedStyle(element).borderTopColor;
    });
    expect(focusBorder).toMatch(/^rgba\(255, 255, 255, 0\.65\d*\)$/);
    expect(await shell.evaluate(element => getComputedStyle(element, "::before").backgroundImage)).toBe("none");
    await editor.blur();
    const brand = heading.locator(".canvas-assistant-page-hero-brand").first();
    const loadedFont = await brand.evaluate(async (element) => {
        const { fontFamily, fontSize, fontStyle, fontWeight } = getComputedStyle(element);
        const faces = await document.fonts.load(`${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`, element.textContent || "");
        return fontStyle === "italic"
            && faces.some((face) => face.family === "Cormorant Garamond" && face.style === "italic" && face.status === "loaded");
    });
    expect(loadedFont).toBe(true);
    const loadedChineseFont = await heading.locator(".canvas-assistant-page-hero-greeting").first().evaluate(async (element) => {
        const { fontFamily, fontSize, fontWeight } = getComputedStyle(element);
        const faces = await document.fonts.load(`${fontWeight} ${fontSize} ${fontFamily}`, "和一起搞创作拍短剧做广告写脚本画分镜做动画剪视频");
        return fontWeight === "200" && faces.some((face) => face.family === "Noto Sans SC" && face.status === "loaded");
    });
    expect(loadedChineseFont).toBe(true);
    const light = heading.locator(".canvas-assistant-page-hero-light");
    const beam = heading.locator(".canvas-assistant-page-hero-beam");
    expect(await beam.count()).toBe(1);
    await light.hover();
    const lightState = await light.evaluate(element => {
        const base = element.querySelector(".canvas-assistant-page-hero-greeting")!.getBoundingClientRect();
        const beam = element.querySelector(".canvas-assistant-page-hero-beam")!;
        const sweep = beam.getAnimations()[0]!;
        sweep.currentTime = 250;
        const from = parseFloat(getComputedStyle(beam).maskPosition);
        sweep.currentTime = 560;
        const { opacity, maskPosition } = getComputedStyle(beam);
        const bounds = beam.getBoundingClientRect();
        const tracks = [...element.querySelectorAll(".canvas-assistant-page-hero-reel-track")];
        const synced = tracks.length === 6 && tracks.every((track, index) => {
            const animation = track.getAnimations()[0];
            return animation?.playState === "running"
                && animation.currentTime === tracks[index % 3]!.getAnimations()[0]!.currentTime;
        });
        return {
            from, to: parseFloat(maskPosition), opacity: Number(opacity), synced,
            duration: sweep.effect?.getTiming().duration,
            aligned: bounds.width === base.width && bounds.height === base.height,
        };
    });
    // A 220%-wide mask moves right as its position percentage decreases.
    expect(lightState.to).toBeLessThan(lightState.from);
    expect(lightState.duration).toBe(1050);
    expect(lightState.opacity).toBeGreaterThan(.9);
    expect(lightState.aligned).toBe(true);
    expect(lightState.synced).toBe(true);
    await beam.evaluate(element => element.getAnimations()[0]!.finished.then(() => {}));
    expect(await beam.evaluate(element => getComputedStyle(element).opacity)).toBe("0");
    await page.mouse.move(0, 0);

    const reel = heading.locator(".canvas-assistant-page-hero-reel").first();
    const reelState = await reel.evaluate(element => {
        const tracks = [...element.querySelectorAll(".canvas-assistant-page-hero-reel-track")];
        const animations = tracks.map(track => track.getAnimations()[0]!);
        const words = Array.from({ length: 8 }, (_, index) => {
            for (const animation of animations) animation.currentTime = 3450 * index + 200;
            return tracks.map(track => {
                const bounds = element.getBoundingClientRect();
                const middle = bounds.top + bounds.height / 2;
                return [...track.children].find(character => {
                    const row = character.getBoundingClientRect();
                    return row.top <= middle && middle < row.bottom;
                })?.textContent;
            }).join("");
        });
        return { words, delays: animations.map(animation => animation.effect?.getTiming().delay) };
    });
    expect(reelState.words).toEqual(["搞创作", "拍短剧", "做广告", "写脚本", "画分镜", "做动画", "剪视频", "搞创作"]);
    expect(reelState.delays).toEqual([0, 75, 150]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await light.hover();
    expect(await beam.evaluate(element => element.getAnimations().length)).toBe(0);
    await page.waitForFunction(() => {
        const tracks = [...document.querySelectorAll(".canvas-assistant-page-hero-reel-track")];
        return tracks.length === 6 && tracks.every(track => {
            const animation = track.getAnimations()[0];
            return animation?.playState === "paused" && animation.currentTime === 0;
        });
    });
    await page.emulateMedia({ reducedMotion: "no-preference" });

    await page.setViewportSize({ width: 360, height: 800 });
    expect(await heading.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return left >= 0 && right <= window.innerWidth && element.scrollWidth <= element.clientWidth + 1;
    })).toBe(true);
    await page.setViewportSize({ width: 1280, height: 840 });

    // 空白启动台零多余顶栏（无历史画布、无外部素材、无重复技能入口）
    expect(await page.locator(".canvas-assistant-header").count()).toBe(0);
    expect(await page.getByRole("link", { name: "在画布中打开" }).count()).toBe(0);

    const starters = page.locator(".canvas-assistant-page-starters");
    const viralCard = starters.getByRole("button", { name: "爆款视频复刻" });
    const ugcCard = starters.getByRole("button", { name: "产品图多语种 UGC 带货" });
    const talkingHeadCard = starters.getByRole("button", { name: "口播视频自动精剪包装" });
    const dramaPrecheckCard = starters.getByRole("button", { name: "微短剧过审与精品预检" });
    expect(await viralCard.isVisible()).toBe(true);
    expect(await ugcCard.isVisible()).toBe(true);
    expect(await talkingHeadCard.isVisible()).toBe(true);
    expect(await dramaPrecheckCard.isVisible()).toBe(true);

    // 桌面端呈克制单行胶囊排布（4 个工作流 + 1 个导演风格菜单）
    const pillBoxes = await starters.locator(".canvas-assistant-page-starter-pill").evaluateAll((els) =>
        els.map((el) => {
            const rect = el.getBoundingClientRect();
            return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width) };
        }),
    );
    expect(pillBoxes).toHaveLength(5);
    expect(Math.abs(pillBoxes[0]!.y - pillBoxes[4]!.y)).toBeLessThanOrEqual(2);

    // /create 挂载仅拉取一次 /api/skills/added，无重复请求
    await page.waitForTimeout(80);
    expect(skillsAddedRequests).toBe(1);

    // Launchpad 输入外盒 min-height: 74px 且内部输入框无纵向溢出
    const inputGeometry = await page.evaluate(() => {
        const outer = document.querySelector<HTMLElement>(".canvas-assistant-page-composer-stage .canvas-assistant-input");
        const inner = outer?.querySelector<HTMLElement>('[role="textbox"], [contenteditable], textarea');
        if (!outer || !inner) return null;
        const outerRect = outer.getBoundingClientRect();
        const innerRect = inner.getBoundingClientRect();
        return {
            outerHeight: outerRect.height,
            innerHeight: innerRect.height,
            overflowBottom: innerRect.bottom - outerRect.bottom,
        };
    });
    expect(inputGeometry).not.toBeNull();
    expect(inputGeometry!.outerHeight).toBeGreaterThanOrEqual(73.5);
    expect(inputGeometry!.overflowBottom).toBeLessThanOrEqual(1);

    // 点击第 4 个短剧预检胶囊：预填提示词、高亮选中态、并挂载对应已安装技能芯片
    await dramaPrecheckCard.click();
    expect(await dramaPrecheckCard.getAttribute("aria-pressed")).toBe("true");
    const composer = page.getByRole("textbox").first();
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.includes("微短剧过审与精品预检");
    }, undefined, { timeout: 5000 });
    expect((await composer.textContent()) || "").toContain("AI生成");
    await page.locator(".canvas-assistant-chip", { hasText: "微短剧过审与精品预检" }).waitFor();

    // 切换点击另一工作流胶囊：预填提示词、高亮选中态、并挂载对应已安装技能芯片
    await ugcCard.click();
    expect(await ugcCard.getAttribute("aria-pressed")).toBe("true");
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.includes("产品图多语种 UGC 带货");
    }, undefined, { timeout: 5000 });
    expect((await composer.textContent()) || "").toContain("5 秒黄金钩子");
    await page.locator(".canvas-assistant-chip", { hasText: "产品图多语种 UGC 带货" }).waitFor();

    // 通过「导演风格」弹层选择 5 个导演风格模板之一
    const styleTrigger = starters.getByRole("button", { name: /导演风格/ });
    await styleTrigger.click();
    const styleMenu = page.getByRole("menu", { name: "导演风格模板" });
    await waitForMenuBelow(page, styleTrigger, styleMenu);
    expect(await styleMenu.getByRole("menuitem").allTextContents()).toEqual(["电影实拍动作", "暗黑奇幻史诗", "自然/科技纪录", "皮克斯 3D 反转", "电影人物微纪录"]);
    await styleMenu.getByRole("menuitem", { name: "电影实拍动作", exact: true }).click();
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.includes("电影级实拍动作");
    }, undefined, { timeout: 5000 });

    // 启动台尚未建画布时也可预先选定预算包，首条发送建画布后自动启用
    const execution = page.getByRole("button", { name: "执行模式", exact: true });
    const executionAppearance = () => execution.evaluate(async (button) => {
        await Promise.allSettled(button.getAnimations().map((animation) => animation.finished));
        const { color, backgroundColor, borderColor, fontWeight } = getComputedStyle(button);
        return { color, backgroundColor, borderColor, fontWeight, icon: button.querySelector("svg")?.outerHTML };
    });
    const askAppearance = await executionAppearance();
    expect(await execution.getAttribute("data-active")).toBeNull();
    await execution.click();
    await page.getByRole("button", { name: /预算内自动执行/ }).click();
    await page.getByRole("button", { name: "¥50", exact: true }).click();
    expect(await execution.innerText()).toContain("自动 · ¥50");
    expect(await execution.getAttribute("data-active")).toBe("true");
    expect(await execution.locator(".canvas-assistant-autoconfirm-dot").count()).toBe(1);
    expect(await executionAppearance()).not.toEqual(askAppearance);
    await execution.click();
    await page.getByRole("button", { name: /预算内自动执行.*首条发送后自动按 ¥50 启用预算包/ }).waitFor();
    await execution.click();
    const continuationsResponse = page.waitForResponse(
        (response) => response.url().includes("/api/assistant/continuations") && response.status() === 200,
    );
    const send = page.getByRole("button", { name: "发送", exact: true });
    expect(await send.evaluate(element => getComputedStyle(element).backgroundColor)).toBe("rgb(245, 245, 245)");
    await send.click();
    await page.getByText(/已收到创作需求：.*电影级实拍动作/).waitFor({ timeout: 10000 });
    await continuationsResponse;
    expect(createdMandates).toHaveLength(1);
    expect(createdMandates[0]).toEqual({ canvasId: createdCanvases[0]!.id, maxAmountCny: 50 });

    expect(pageErrors).toEqual([]);
    await context.close();
}, 30000);

test("创作对话框合并添加入口并将资产引用和技能交给助手", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    try {
        await page.goto(`${server.url}create?composerPreview=1`);
        const add = page.getByRole("button", { name: "添加素材或技能", exact: true });
        const editor = page.getByRole("textbox", { name: "给助手的消息" });
        const send = page.getByRole("button", { name: "发送", exact: true });
        await add.waitFor();
        expect(await send.isDisabled()).toBe(true);
        const shell = page.locator('.canvas-assistant-composer[data-studio-launchpad="true"]');
        const initialShell = (await shell.boundingBox())!;
        const initialAdd = (await add.boundingBox())!;
        const initialEditor = (await editor.boundingBox())!;
        expect(initialShell.width).toBeLessThanOrEqual(760);
        expect(initialEditor.width).toBeGreaterThan(initialShell.width - 44);
        expect(Math.abs(initialEditor.x - initialAdd.x)).toBeLessThanOrEqual(8);
        expect(initialAdd.y).toBeGreaterThanOrEqual(initialEditor.y + initialEditor.height);
        expect(initialAdd.width).toBe(28);
        expect(initialAdd.height).toBe(28);
        expect(await page.getByRole("button", { name: "格式要求", exact: true }).count()).toBe(0);
        const tooltip = page.getByRole("tooltip").first();
        await page.getByRole("button", { name: "执行模式", exact: true }).hover();
        await expect(tooltip.waitFor({ state: "visible", timeout: 350 })).rejects.toThrow("Timeout");
        expect(await page.getByRole("button", { name: "运行设置", exact: true }).count()).toBe(0);
        expect(await page.getByRole("button", { name: "模型与思考强度" }).isDisabled()).toBe(true);

        await page.setViewportSize({ width: 768, height: 390 });
        const execution = page.getByRole("button", { name: "执行模式", exact: true });
        await execution.click();
        const executionMenu = page.getByRole("group", { name: "执行模式", exact: true });
        await waitForMenuBelow(page, execution, executionMenu);
        expect(await executionMenu.getByText("执行模式", { exact: true }).count()).toBe(0);
        expect(await executionMenu.getByText("决定助手推进画布修改与付费生成时的确认方式。", { exact: true }).count()).toBe(0);
        const scope = executionMenu.getByRole("group", { name: "可修改的画布" });
        expect(await scope.getByRole("button", { name: "当前画布" }).getAttribute("aria-pressed")).toBe("true");
        const lastMode = scope.getByRole("button", { name: "所有画布" });
        await lastMode.scrollIntoViewIfNeeded();
        const lastModeBox = (await lastMode.boundingBox())!;
        expect(lastModeBox.y + lastModeBox.height).toBeLessThanOrEqual(390);
        await page.getByRole("heading", { name: "和 qisiTV Agent 一起创作" }).click();
        await executionMenu.waitFor({ state: "hidden" });

        await page.setViewportSize({ width: 360, height: 820 });
        const compactAdd = (await add.boundingBox())!;
        const compactEditor = (await editor.boundingBox())!;
        expect(compactAdd.y).toBeGreaterThanOrEqual(compactEditor.y + compactEditor.height);
        expect(Math.abs(compactEditor.x - compactAdd.x)).toBeLessThanOrEqual(8);
        const compactSend = (await send.boundingBox())!;
        expect(compactSend.x + compactSend.width).toBeLessThanOrEqual(360);
        await add.click();
        await page.getByRole("menuitem", { name: "技能" }).click();
        const narrowSkills = page.getByRole("group", { name: "已安装技能" });
        await waitForMenuBelow(page, add, narrowSkills);
        const narrowPicker = (await narrowSkills.boundingBox())!;
        expect(narrowPicker.x).toBeGreaterThanOrEqual(0);
        expect(narrowPicker.x + narrowPicker.width).toBeLessThanOrEqual(360);
        expect(await editor.boundingBox()).toEqual(compactEditor);
        await page.getByRole("button", { name: "添加素材", exact: true }).click();
        expect(await page.getByRole("menuitem", { name: "文件和素材", exact: true }).isVisible()).toBe(true);
        await add.click();
        await page.setViewportSize({ width: 1440, height: 900 });

        expect(await page.getByRole("button", { name: /把剧本拆成分镜草案/ }).count()).toBe(0);
        await editor.press("Tab");
        expect(await editor.evaluate(element => element.contains(document.activeElement))).toBe(false);
        expect(await send.isDisabled()).toBe(true);
        await editor.fill("参考现有素材，列出三个镜头的画面和动作。");
        await send.hover();
        await expect(tooltip.waitFor({ state: "visible", timeout: 350 })).rejects.toThrow("Timeout");

        for (const action of ["文件和素材", "文件夹"]) {
            await add.click();
            const addMenu = page.locator(".canvas-assistant-studio-add-popup");
            await waitForMenuBelow(page, add, addMenu);
            expect(Math.abs(await addMenu.evaluate(element => element.offsetHeight) - 152)).toBeLessThanOrEqual(6);
            const chooserPromise = page.waitForEvent("filechooser");
            const option = page.getByRole("menuitem", { name: action, exact: true });
            expect(await option.innerText()).toBe(action);
            await option.click();
            const chooser = await chooserPromise;
            expect(await chooser.element().getAttribute("webkitdirectory") !== null).toBe(action === "文件夹");
            if (action === "文件和素材") await chooser.setFiles([]);
        }

        await add.click();
        await page.getByRole("menuitem", { name: "资产库" }).click();
        const library = page.getByRole("dialog");
        await library.getByRole("button", { name: "文本", exact: true }).click();
        await library.getByRole("button", { name: "分镜准备" }).click();
        await library.getByRole("button", { name: /引用已选素材/ }).click();
        await editor.getByText("分镜准备", { exact: true }).waitFor();

        const editorBeforeSkills = await editor.boundingBox();
        const sendBeforeSkills = await send.boundingBox();
        await add.press("Enter");
        const firstAddOption = page.getByRole("menuitem", { name: "文件和素材", exact: true });
        await page.waitForFunction(element => element === document.activeElement, await firstAddOption.elementHandle());
        for (const name of ["文件夹", "资产库", "技能"]) {
            await page.keyboard.press("ArrowDown");
            const option = page.getByRole("menuitem", { name, exact: true });
            await page.waitForFunction(element => element === document.activeElement, await option.elementHandle());
        }
        await page.keyboard.press("Enter");
        const skills = page.getByRole("group", { name: "已安装技能" });
        const search = skills.getByRole("textbox", { name: "搜索已安装技能" });
        await search.waitFor();
        expect(await search.evaluate(element => element === document.activeElement)).toBe(true);
        expect(await editor.boundingBox()).toEqual(editorBeforeSkills);
        expect(await send.boundingBox()).toEqual(sendBeforeSkills);
        await search.press("Escape");
        await skills.waitFor({ state: "hidden" });
        expect(await add.getAttribute("aria-expanded")).toBe("false");
        expect(await add.evaluate(element => element === document.activeElement)).toBe(true);
        await add.click();
        await page.getByRole("menuitem", { name: "技能" }).click();
        await search.fill("带货");
        expect(await skills.getByRole("button", { name: /爆款视频复刻/ }).count()).toBe(0);
        expect(await skills.getByRole("button", { name: "产品图多语种 UGC 带货", exact: true }).innerText()).toBe("产品图多语种 UGC 带货");
        await skills.getByRole("button", { name: "预览技能 产品图多语种 UGC 带货", exact: true }).click();
        const preview = page.getByRole("group", { name: "技能预览" });
        await preview.getByText("用产品素材制作多语种带货内容。", { exact: true }).waitFor();
        await preview.getByRole("button", { name: "返回技能" }).click();
        expect(await search.inputValue()).toBe("带货");
        await skills.getByRole("button", { name: "新建技能" }).click();
        const createSkill = page.getByRole("heading", { name: "创建技能" });
        await createSkill.waitFor();
        await page.getByRole("button", { name: "关闭技能编辑" }).click();
        await createSkill.waitFor({ state: "hidden" });
        await add.click();
        await page.getByRole("menuitem", { name: "技能" }).click();
        await search.fill("带货");
        await search.press("ArrowDown");
        const chosenSkill = skills.getByRole("button", { name: "产品图多语种 UGC 带货", exact: true });
        expect(await chosenSkill.evaluate(element => element === document.activeElement)).toBe(true);
        await page.keyboard.press("Enter");
        await skills.waitFor({ state: "hidden" });
        const attachedSkill = page.getByRole("button", { name: /移除技能.*多语种 UGC 带货/ });
        expect(await attachedSkill.evaluate(el => el.closest(".canvas-assistant-chips")?.nextElementSibling?.matches(".canvas-assistant-composer-bar"))).toBe(true);
        await send.click();
        await page.getByText(/已收到创作需求/).waitFor();
        await verifyConversationComposerLayout(page);
        expect(chatRequests[0]?.references).toEqual([{ kind: "asset", id: "composer-storyboard" }]);
        expect(chatRequests[0]?.skills.map(skill => skill.skillId)).toEqual(["product-multilingual-ugc"]);
    } finally {
        await page.close();
    }
}, 30000);

test("启动工作流等待已安装技能，缺失时由用户明确选择仅发送提示词", async () => {
    installedSkills = [];
    const page = await browser.newPage();
    try {
        let releaseSkills!: () => void;
        const waitForSkills = new Promise<void>(resolve => { releaseSkills = resolve; });
        await page.route("**/api/skills/added", async route => {
            await waitForSkills;
            await route.continue();
        });
        await page.goto(`${server.url}launch?skill=viral-video-clone&prompt=旧片新剪`);
        await page.getByText("旧片新剪", { exact: true }).waitFor();
        const send = page.getByRole("button", { name: "发送", exact: true });
        expect(await send.isDisabled()).toBe(true);
        releaseSkills();
        await page.getByText("所选技能尚未安装", { exact: false }).waitFor();
        expect(await send.isDisabled()).toBe(true);
        await page.getByRole("button", { name: "仅发送提示词" }).click();
        await send.click();
        await page.getByText("已收到创作需求：旧片新剪").waitFor();
        expect(chatRequests.map(request => request.skills)).toEqual([[]]);
    } finally {
        await page.close();
    }
}, 15000);

test("/launch 深链参数水合技能与提示词，首次发送自动建画布并直连真实 assistant/chat 且开放画布跳转", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => { pageErrors.push(error.message); console.error("[pageerror]", error); });
    page.on("console", (msg) => { if (msg.type() === "error") console.error("[console.error]", msg.text()); });

    await page.goto(`${server.url}launch?seedVideoAttachment=1&skill=viral-video-clone&prompt=${encodeURIComponent("帮我复刻一条美妆开箱爆款短视频")}`);
    await page.getByRole("heading", { name: "和 qisiTV Agent 一起创作" }).waitFor({ timeout: 10000 });
    await page.locator(".canvas-assistant-chip", { hasText: "爆款视频复刻" }).waitFor();

    const composer = page.getByRole("textbox").first();
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.trim() === "帮我复刻一条美妆开箱爆款短视频";
    }, undefined, { timeout: 5000 });
    expect(((await composer.textContent()) || "").trim()).toBe("帮我复刻一条美妆开箱爆款短视频");

    await composer.press("Home");
    await page.getByRole("button", { name: "引用 视频 1 · clip.mp4" }).click();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText(/^已收到创作需求：/).waitFor({ timeout: 10000 });
    expect(await page.getByText("对话还没读回来").count()).toBe(0);

    expect(createdCanvases).toHaveLength(1);
    const createdId = createdCanvases[0]!.id;
    expect(createdCanvases[0]!.title).toBe("@视频 1 帮我复刻一条美妆开箱爆款短视频");
    expect(chatRequests).toHaveLength(1);
    expect(chatRequests[0]).toMatchObject({
        canvasId: createdId,
        message: "@[attachment:clip-res:clip-asset] 帮我复刻一条美妆开箱爆款短视频",
    });
    expect(chatRequests[0]!.skills.map((item) => item.skillId)).toEqual(["viral-video-clone"]);
    expect(legacyConversationRequests).toEqual([]);

    // URL 已替换为 ?canvasId=<id>，顶栏「在画布中打开」指向 /canvas/<id>（无重复技能/历史画布/外部素材入口）
    const currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.get("canvasId")).toBe(createdId);
    const openCanvasLink = page.getByRole("link", { name: "在画布中打开" });
    await openCanvasLink.waitFor();
    expect(await openCanvasLink.getAttribute("href")).toBe(`/canvas/${encodeURIComponent(createdId)}`);
    const projectHeading = page.locator(".canvas-assistant-header").getByRole("heading");
    const projectBible = page.getByRole("button", { name: "创作设定集" });
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 840 });
        const titleBox = (await projectHeading.boundingBox())!;
        const compact = (await openCanvasLink.boundingBox())!;
        expect(compact.width).toBe(28);
        expect(compact.x - titleBox.x - titleBox.width).toBeCloseTo(6, 0);

        await openCanvasLink.hover();
        const link = await openCanvasLink.elementHandle();
        await page.waitForFunction((element) => element!.getBoundingClientRect().width > 64, link);
        const expanded = (await openCanvasLink.boundingBox())!;
        const bibleBox = (await projectBible.boundingBox())!;
        expect(expanded.x + expanded.width).toBeLessThanOrEqual(bibleBox.x);

        await page.mouse.move(0, 190);
        await page.waitForFunction((element) => element!.getBoundingClientRect().width === 28, link);
    }
    await openCanvasLink.click();
    await page.getByTestId("canvas-editor-target").waitFor();
    expect(await page.getByRole("link", { name: "打开技能市场和我的投稿" }).count()).toBe(0);

    await page.goto(`${server.url}create`);
    await page.getByRole("heading", { name: "和 qisiTV Agent 一起创作" }).waitFor({ timeout: 5000 });
    expect(await page.getByRole("link", { name: "在画布中打开" }).count()).toBe(0);

    await page.goto(`${server.url}create?canvasId=${encodeURIComponent(createdId)}`);
    await page.getByText(/^已收到创作需求：/).waitFor({ timeout: 5000 });
    expect(await page.getByRole("link", { name: "在画布中打开" }).getAttribute("href")).toBe(`/canvas/${encodeURIComponent(createdId)}`);

    expect(pageErrors).toEqual([]);
    await context.close();
}, 30000);

test("首条发送创建画布期间禁用快捷工作流胶囊，离开 /create 后不会误发消息或回写路由", async () => {
    canvasCreateDelayMs = 180;
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => { pageErrors.push(error.message); console.error("[pageerror]", error); });
    page.on("console", (msg) => { if (msg.type() === "error") console.error("[console.error]", msg.text()); });

    await page.goto(`${server.url}launch?prompt=${encodeURIComponent("测试建画布期间切走页面")}`);
    await page.getByRole("heading", { name: "和 qisiTV Agent 一起创作" }).waitFor({ timeout: 10000 });
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.trim() === "测试建画布期间切走页面";
    }, undefined, { timeout: 5000 });

    await page.getByRole("button", { name: "发送", exact: true }).click();

    // 建画布请求进行中：快捷胶囊处于禁用态
    await page.waitForFunction(() => {
        const starterBtn = document.querySelector<HTMLButtonElement>(".canvas-assistant-page-starter-pill");
        return Boolean(starterBtn?.disabled);
    }, undefined, { timeout: 3000 });

    // 建画布尚未完成时切换路由离开 /create，触发完整卸载
    await page.evaluate(() => {
        window.history.pushState({}, "", "/skills");
        window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.getByTestId("skills-target").waitFor({ timeout: 5000 });

    // 等待建画布请求落盘之后，路由仍停留在 /skills 且不发出任何 /api/assistant/chat
    await page.waitForTimeout(300);
    expect(new URL(page.url()).pathname).toBe("/skills");
    expect(chatRequests).toHaveLength(0);
    expect(pageErrors).toEqual([]);
    await context.close();
}, 30000);

test("旧创作对话归档抽屉可读取及导出历史记录", async () => {
    legacyRecords = [{ id: "legacy-1", updatedAt: "2026-11-11T01:00:00Z", document: {
        title: "旧创作记录", messages: [{ id: "msg-1", role: "user", content: "旧版分镜提示词" }],
    } }];
    const page = await browser.newPage();
    try {
        await page.goto(`${server.url}legacy-archive`);
        await page.getByRole("button", { name: "旧创作记录" }).click();
        await page.getByText("旧版分镜提示词", { exact: true }).waitFor();
        const download = page.waitForEvent("download");
        await page.getByRole("button", { name: "导出 Markdown" }).click();
        expect((await download).suggestedFilename()).toBe("旧创作记录.md");
        await page.evaluate(() => {
            window.go = { main: { DesktopApp: {
                SaveOwnedArtifact: async (name: string, base64: string) => {
                    const content = new TextDecoder().decode(Uint8Array.from(atob(base64), character => character.charCodeAt(0)));
                    document.body.dataset.archiveSave = `${name}\n${content}`;
                    return true;
                },
            } } } as typeof window.go;
        });
        await page.getByRole("button", { name: "导出 Markdown" }).click();
        await page.waitForFunction(() => document.body.dataset.archiveSave?.includes("旧版分镜提示词"));
        expect(await page.locator("body").getAttribute("data-archive-save")).toContain("旧创作记录.md");
        expect(legacyConversationRequests).toEqual(["GET /api/creation-conversations"]);
    } finally {
        await page.close();
    }
}, 15000);

test("切换画布会清掉残留的待挂载技能与设定集抽屉状态，且空画布加载完成后仍保留上下文顶栏", async () => {
    skillsDelayMs = 160;
    const now = new Date().toISOString();
    storedCanvases.set("canvas-hist-1", {
        id: "canvas-hist-1",
        title: "历史画布一号",
        nodes: [],
        connections: [],
        revision: 1,
        updatedAt: now,
    });
    storedCanvases.set("canvas-hist-2", {
        id: "canvas-hist-2",
        title: "历史画布二号",
        nodes: [],
        connections: [],
        revision: 1,
        updatedAt: now,
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => { pageErrors.push(error.message); console.error("[pageerror]", error); });
    page.on("console", (msg) => { if (msg.type() === "error") console.error("[console.error]", msg.text()); });

    // 携带 skill 深链打开 /launch，此时 /api/skills/added 尚未返回（requestedSkillId 仍挂起）
    await page.goto(`${server.url}launch?skill=viral-video-clone`);
    await page.getByRole("heading", { name: "和 qisiTV Agent 一起创作" }).waitFor({ timeout: 10000 });

    // 在技能列表返回前切到历史画布一号；待历史与技能列表都返回后，空画布依然保留上下文顶栏且不误挂旧技能
    const hist1Response = page.waitForResponse(
        (response) => response.url().includes("/api/assistant/history") && response.url().includes("canvas-hist-1"),
    );
    await page.evaluate(() => {
        window.history.pushState({}, "", "/create?canvasId=canvas-hist-1");
        window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await hist1Response;
    await page.waitForTimeout(80);
    await page.getByRole("link", { name: "在画布中打开" }).waitFor({ timeout: 5000 });
    expect(await page.getByRole("button", { name: "创作设定集" }).isVisible()).toBe(true);
    expect(await page.getByRole("button", { name: "历史对话" }).isVisible()).toBe(true);

    await page.getByRole("button", { name: "添加素材或技能" }).click();
    await page.getByRole("menuitem", { name: "技能" }).click();
    await page.getByRole("group", { name: "已安装技能" }).getByRole("button", { name: "爆款视频复刻", exact: true }).waitFor({ timeout: 5000 });
    expect(await page.locator(".canvas-assistant-chip", { hasText: "爆款视频复刻" }).count()).toBe(0);

    // 再切到历史画布二号并打开设定集抽屉，然后浏览器返回到历史画布一号（仍保持画布态），抽屉应自动关闭
    const hist2Response = page.waitForResponse(
        (response) => response.url().includes("/api/assistant/history") && response.url().includes("canvas-hist-2"),
    );
    await page.evaluate(() => {
        window.history.pushState({}, "", "/create?canvasId=canvas-hist-2");
        window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await hist2Response;
    await page.waitForFunction(() => new URL(window.location.href).searchParams.get("canvasId") === "canvas-hist-2", undefined, { timeout: 5000 });

    await page.getByRole("button", { name: "创作设定集" }).click();
    await page.locator(".ant-drawer-open").waitFor({ timeout: 5000 });
    await page.goBack();
    await page.waitForFunction(() => new URL(window.location.href).searchParams.get("canvasId") === "canvas-hist-1", undefined, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelectorAll(".ant-drawer-open").length === 0, undefined, { timeout: 5000 });

    expect(pageErrors).toEqual([]);
    await context.close();
}, 30000);
