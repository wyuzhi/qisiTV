import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";

import { compileAppStyles } from "./helpers/app-styles";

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
let chatRequests: { canvasId: string; message: string; skills: { skillId: string }[] }[] = [];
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
        define: {
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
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
            if (pathname === "/api/assistant/chat" && req.method === "POST") {
                const body = (await req.json()) as { canvasId: string; message: string; skills?: { skillId: string }[] };
                chatRequests.push({
                    canvasId: body.canvasId,
                    message: body.message,
                    skills: body.skills || [],
                });
                const reply = `已收到创作需求：${body.message}`;
                const sessionId = `sess-${body.canvasId}`;
                const turn = {
                    turnId: `turn-${chatRequests.length}`,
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
                const encoder = new TextEncoder();
                const stream = new ReadableStream({
                    start(controller) {
                        const emit = (payload: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
                        emit({ type: "session", sessionId });
                        emit({ type: "text_snapshot", text: reply });
                        emit({ type: "turn_end", turnId: turn.turnId, sessionId, reply, toolCalls: [], error: null, cancelled: false, skills: body.skills || [] });
                        controller.close();
                    },
                });
                return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
            }
            if (pathname.startsWith("/api/")) return ok({});
            const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/harness.css"></head><body class="app-product-overlays"><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`;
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

test("/create 首页渲染极简 Agent 启动台、单行工作流胶囊与导演风格菜单，点击后自动填充提示词并挂载技能", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => { pageErrors.push(error.message); console.error("[pageerror]", error); });
    page.on("console", (msg) => { if (msg.type() === "error") console.error("[console.error]", msg.text()); });

    await page.goto(`${server.url}create`);
    await page.getByRole("heading", { name: "和 BeefTV 一起创作" }).waitFor({ timeout: 10000 });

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
    await starters.getByRole("button", { name: /导演风格/ }).click();
    const styleMenu = page.getByRole("menu", { name: "导演风格模板" });
    expect(await styleMenu.getByRole("menuitem").count()).toBe(5);
    await styleMenu.getByRole("menuitem", { name: /电影实拍动作/ }).click();
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.includes("电影级实拍动作");
    }, undefined, { timeout: 5000 });

    // 启动台尚未建画布时也可预先选定预算包，首条发送建画布后自动启用
    await page.getByRole("button", { name: "执行模式", exact: true }).click();
    await page.getByRole("button", { name: /预算内自动执行/ }).click();
    await page.getByRole("button", { name: /¥50/ }).click();
    expect(await page.getByRole("button", { name: "执行模式", exact: true }).innerText()).toContain("自动 · ¥50");
    const continuationsResponse = page.waitForResponse(
        (response) => response.url().includes("/api/assistant/continuations") && response.status() === 200,
    );
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText(/已收到创作需求：.*电影级实拍动作/).waitFor({ timeout: 10000 });
    await continuationsResponse;
    expect(createdMandates).toHaveLength(1);
    expect(createdMandates[0]).toEqual({ canvasId: createdCanvases[0]!.id, maxAmountCny: 50 });

    expect(pageErrors).toEqual([]);
    await context.close();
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

    await page.goto(`${server.url}launch?skill=viral-video-clone&prompt=${encodeURIComponent("帮我复刻一条美妆开箱爆款短视频")}`);
    await page.getByRole("heading", { name: "和 BeefTV 一起创作" }).waitFor({ timeout: 10000 });
    await page.locator(".canvas-assistant-chip", { hasText: "爆款视频复刻" }).waitFor();

    const composer = page.getByRole("textbox").first();
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('.canvas-assistant-input [role="textbox"], .canvas-assistant-input textarea');
        const value = el instanceof HTMLTextAreaElement ? el.value : el?.textContent || "";
        return value.trim() === "帮我复刻一条美妆开箱爆款短视频";
    }, undefined, { timeout: 5000 });
    expect(((await composer.textContent()) || "").trim()).toBe("帮我复刻一条美妆开箱爆款短视频");

    // 发送首条消息（即使初始 /api/assistant/history 存在 40ms 延迟，也不能因 continuation 竞态报「对话还没读回来」）
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("已收到创作需求：帮我复刻一条美妆开箱爆款短视频").waitFor({ timeout: 10000 });
    expect(await page.getByText("对话还没读回来").count()).toBe(0);

    expect(createdCanvases).toHaveLength(1);
    const createdId = createdCanvases[0]!.id;
    expect(createdCanvases[0]!.title).toBe("帮我复刻一条美妆开箱爆款短视频");
    expect(chatRequests).toHaveLength(1);
    expect(chatRequests[0]).toMatchObject({
        canvasId: createdId,
        message: "帮我复刻一条美妆开箱爆款短视频",
    });
    expect(chatRequests[0]!.skills.map((item) => item.skillId)).toEqual(["viral-video-clone"]);
    expect(legacyConversationRequests).toEqual([]);

    // URL 已替换为 ?canvasId=<id>，顶栏「在画布中打开」指向 /canvas/<id>（无重复技能/历史画布/外部素材入口）
    const currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.get("canvasId")).toBe(createdId);
    const openCanvasLink = page.getByRole("link", { name: "在画布中打开" });
    await openCanvasLink.waitFor();
    expect(await openCanvasLink.getAttribute("href")).toBe(`/canvas/${encodeURIComponent(createdId)}`);
    expect(await page.getByRole("link", { name: "打开技能市场和我的投稿" }).count()).toBe(0);

    // 回到干净启动台后再切回刚才的画布对话
    await page.goto(`${server.url}create`);
    await page.getByRole("heading", { name: "和 BeefTV 一起创作" }).waitFor({ timeout: 5000 });
    expect(await page.getByRole("link", { name: "在画布中打开" }).count()).toBe(0);

    await page.goto(`${server.url}create?canvasId=${encodeURIComponent(createdId)}`);
    await page.getByText("已收到创作需求：帮我复刻一条美妆开箱爆款短视频").waitFor({ timeout: 5000 });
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
    await page.getByRole("heading", { name: "和 BeefTV 一起创作" }).waitFor({ timeout: 10000 });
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
    await page.getByRole("heading", { name: "和 BeefTV 一起创作" }).waitFor({ timeout: 10000 });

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

    await page.getByRole("button", { name: "选择技能" }).click();
    await page.locator(".canvas-assistant-picker").getByRole("button", { name: /爆款视频复刻/ }).waitFor({ timeout: 5000 });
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
