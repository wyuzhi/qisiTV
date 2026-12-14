import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";

// 思考与正文均边生成边流式渲染，长回复中可自由回看旧消息。
let browser: Browser, server: ReturnType<typeof Bun.serve>;
let chatRequests = 0;
let continueThinking: (() => void) | undefined;
const pendingStreamMessages = new Map<string, string>();
let advanceTranscript: (() => void) | undefined;

const CHUNKS = ["第一段内容。", "第二段内容。", "第三段内容。", "第四段内容。"];
const CHUNK_GAP_MS = 750;
const THINKING_GAP_MS = 600;

type Line = (payload: unknown) => void;

function ndjsonStream(script: (line: Line) => Promise<void>): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        async start(controller) {
            const line: Line = (payload) => controller.enqueue(encoder.encode(JSON.stringify(payload) + "\n"));
            line({ type: "session", sessionId: "stream-session" });
            await script(line);
            controller.close();
        },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
}

async function slowTextTurn(line: Line) {
    let text = "";
    for (const [index, chunk] of CHUNKS.entries()) {
        await new Promise((resolve) => setTimeout(resolve, CHUNK_GAP_MS));
        text += chunk;
        line({ type: "text_snapshot", text });
        // 工具进度夹在正文中间：工具前后的正文都要留着，且不重复。
        if (index === 1) line({ type: "lifecycle", phase: "tool", toolName: "canvas_get" });
    }
    await new Promise((resolve) => setTimeout(resolve, CHUNK_GAP_MS));
    line({ type: "turn_end", reply: text, toolCalls: [], error: null, cancelled: false });
}

/** 终态里的三段思考；进行中的快照用同一批文本，只是最后一段还是 streaming。 */
const THINKING_DONE = [
    { id: "entry:0", text: "先读画布上的两个节点，确认它们是开场和冲突。", status: "done" as const },
    { id: "entry:1", text: "再看时间线。", status: "done" as const },
    { id: "entry:2", text: "现在把结论写下来。", status: "done" as const },
];

async function slowThinkingTurn(line: Line) {
    const gap = () => new Promise((resolve) => setTimeout(resolve, THINKING_GAP_MS));
    const firstObserved = new Promise<void>((resolve) => { continueThinking = resolve; });
    await gap();
    line({ type: "reasoning_snapshot", segments: [{ id: "live-1:0", text: "先读画布上的两个节点。", status: "streaming" }] });
    // 默认折叠时正文不在 DOM 中；等测试实际展开并观察首段后再发下一段。
    // 否则点击耗时超过 600ms 就会漏采首段，误判为产品把增量攒到最后。
    await firstObserved;
    line({ type: "reasoning_snapshot", segments: [THINKING_DONE[0], { id: "live-2:1", text: "再看时间线。", status: "streaming" }] });
    await gap();
    // 工具夹在两段思考之间：工具进度仍是单独一行，不并入思考。
    line({ type: "lifecycle", phase: "tool", toolName: "canvas_get" });
    line({ type: "reasoning_snapshot", segments: [THINKING_DONE[0], THINKING_DONE[1], { id: "live-3:2", text: "现在把结论写下来。", status: "streaming" }] });
    await gap();
    line({ type: "text_snapshot", text: "第一段正文。" });
    await gap();
    line({ type: "text_snapshot", text: "第一段正文。第二段正文。" });
    await gap();
    line({ type: "turn_end", reply: "第一段正文。第二段正文。", toolCalls: [{ toolCallId: "t1", tool: "canvas_get" }], reasoning: THINKING_DONE, error: null, cancelled: false });
}

async function longTranscriptTurn(line: Line) {
    const next = () => new Promise<void>(resolve => { advanceTranscript = resolve; });
    const firstUpdate = next();
    let reply = Array.from({ length: 26 }, (_, index) => `镜头 ${index + 1} 的分镜详细说明和剪辑要点。`).join("\n\n");
    line({ type: "text_snapshot", text: reply });
    await firstUpdate;
    const finish = next();
    for (let index = 1; index <= 18; index++) {
        const delta = `\n\n流式补充 ${index}。`;
        reply += delta;
        line({ type: "text_delta", delta });
    }
    await finish;
    reply += "\n\n## 交付清单\n\n| 类型 | 数量 |\n| --- | --- |\n| 分镜 | 26 |\n\n这就是完整回复的结尾。";
    line({ type: "turn_end", reply, toolCalls: [], error: null, cancelled: false });
}

/** 宿主在生成中把思考清空（块被替换成空或 redacted）：整段替换为空数组。 */
async function clearedThinkingTurn(line: Line) {
    const gap = () => new Promise((resolve) => setTimeout(resolve, THINKING_GAP_MS));
    await gap();
    line({ type: "reasoning_snapshot", segments: [{ id: "live-1:0", text: "这一段稍后会被清掉。", status: "streaming" }] });
    await gap();
    line({ type: "reasoning_snapshot", segments: [] });
    await gap();
    line({ type: "text_snapshot", text: "已经重新看过画布。" });
    await gap();
    line({ type: "turn_end", reply: "已经重新看过画布。", toolCalls: [], reasoning: [], error: null, cancelled: false });
}

/** 终态说这一轮没有可读思考：流里显示过的那段不能在结算后留下。 */
async function settledEmptyThinkingTurn(line: Line) {
    const gap = () => new Promise((resolve) => setTimeout(resolve, THINKING_GAP_MS));
    await gap();
    line({ type: "reasoning_snapshot", segments: [{ id: "live-1:0", text: "这一段终态会被清掉。", status: "streaming" }] });
    await gap();
    line({ type: "text_snapshot", text: "已经重新看过画布。" });
    await gap();
    line({ type: "turn_end", reply: "已经重新看过画布。", toolCalls: [], reasoning: [], error: null, cancelled: false });
}

beforeAll(async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/assistant-stream-harness.tsx"],
        target: "browser",
        define: {
            "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"', "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"', "process.env.NODE_ENV": '"production"',
        },
        plugins: [{
            name: "test-source",
            setup(builder) {
                builder.onResolve({ filter: /^@\// }, args => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
                builder.onResolve({ filter: /^\/fonts\// }, args => ({ path: args.path, external: true }));
            },
        }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find(output => output.path.endsWith(".js"))!.text();
    const css = await Promise.all(build.outputs.filter(output => output.path.endsWith(".css")).map(output => output.text()));
    const ok = (data: unknown) => Response.json({ code: 0, data });
    server = Bun.serve({
        port: 0,
        idleTimeout: 30,
        async fetch(req) {
            const pathname = new URL(req.url).pathname;
            if (pathname === "/test/continue-thinking" && req.method === "POST") {
                continueThinking?.();
                continueThinking = undefined;
                return ok({});
            }
            if (pathname === "/test/advance-transcript" && req.method === "POST") {
                const advance = advanceTranscript;
                advanceTranscript = undefined;
                advance?.();
                return ok({});
            }
            if (pathname.startsWith("/fonts/")) return new Response(Bun.file(new URL("../public" + pathname, import.meta.url)));
            if (pathname === "/harness.css") return new Response(css.join("\n"), { headers: { "content-type": "text/css" } });
            if (pathname === "/harness.js") return new Response(js, { headers: { "content-type": "application/javascript" } });
            if (pathname.endsWith("/assistant/ui-session")) return ok({ token: "synthetic-only", expiresAt: new Date(Date.now() + 1_800_000).toISOString() });
            if (pathname.endsWith("/assistant/status")) return ok({ available: true });
            if (pathname.endsWith("/assistant/sessions")) return ok({ currentSessionId: "stream-session", sessions: [] });
            if (pathname.endsWith("/assistant/history")) return ok({ sessionId: "stream-session", turns: [], active: null });
            if (pathname.endsWith("/assistant/turns") && req.method === "POST") {
                chatRequests++;
                const body = await req.json().catch(() => null) as { message?: string; requestId?: string } | null;
                const message = String(body?.message || "");
                const turnId = `stream-turn-${chatRequests}`;
                pendingStreamMessages.set(turnId, message);
                return ok({ admitted: true, sessionId: "stream-session", turnId, requestId: body?.requestId, status: "running" });
            }
            if (pathname.includes("/assistant/turns/") && pathname.endsWith("/stream")) {
                const turnId = decodeURIComponent(pathname.split("/").slice(-2, -1)[0] || "");
                const message = pendingStreamMessages.get(turnId) || "";
                if (message === "长回复") return ndjsonStream(longTranscriptTurn);
                if (message.includes("清空")) return ndjsonStream(clearedThinkingTurn);
                if (message.includes("终态")) return ndjsonStream(settledEmptyThinkingTurn);
                return ndjsonStream(message.includes("想") ? slowThinkingTurn : slowTextTurn);
            }
            if (pathname.startsWith("/api/")) return ok({});
            return new Response('<html><link rel="stylesheet" href="/harness.css"><div id="root"></div><script type="module" src="/harness.js"></script></html>', { headers: { "content-type": "text/html" } });
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        .find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);
afterAll(async () => { await browser?.close(); server?.stop(true); });

async function waitForReceived(page: Page, tail: string) {
    await page.waitForFunction(value => document.querySelector('[data-testid="stream-received"]')
        ?.getAttribute("data-tail")?.endsWith(value) === true, tail);
}

const advanceTranscriptPhase = (page: Page) => page.evaluate(() => fetch("/test/advance-transcript", { method: "POST" }));

test("正文边生成边流式渲染，长回复完成后落到回复底部且不重复", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
        await page.goto(new URL("?page", server.url).toString());
        await page.getByRole("button", { name: "长回复", exact: true }).click();
        const log = page.getByRole("region", { name: "对话消息", exact: true });
        const frame = log.locator(".canvas-assistant-reply");
        await waitForReceived(page, "镜头 26 的分镜详细说明和剪辑要点。");
        await frame.getByText("镜头 26 的分镜详细说明和剪辑要点。", { exact: true }).waitFor();
        expect(await page.getByTestId("streaming").innerText()).toBe("true");
        await advanceTranscriptPhase(page);
        await waitForReceived(page, "流式补充 18。");
        await frame.getByText("流式补充 18。", { exact: true }).waitFor();
        expect(await page.getByTestId("streaming").innerText()).toBe("true");

        await advanceTranscriptPhase(page);
        await page.waitForFunction(() => document.querySelector('[data-testid="streaming"]')?.textContent === "false", undefined, { timeout: 10_000 });
        await frame.getByText("这就是完整回复的结尾。", { exact: true }).waitFor();

        const ending = await frame.getByText("这就是完整回复的结尾。", { exact: true }).boundingBox();
        const bounds = await log.boundingBox();
        expect(ending!.y + ending!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height);
        expect(ending!.y).toBeGreaterThanOrEqual(bounds!.y);
        expect(await frame.getByRole("cell", { name: "分镜", exact: true }).count()).toBe(1);
        expect(await log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
    } finally { await page.close(); }
}, 15000);

test("思考默认折叠，展开能看到增量，正文与思考分开", async () => {
    const page = await browser.newPage();
    const requestsBefore = chatRequests;
    try {
        await page.goto(server.url.toString());
        await page.evaluate(() => {
            const samples: string[] = [];
            (window as unknown as { reasoningSamples: string[] }).reasoningSamples = samples;
            setInterval(() => {
                const element = document.querySelector('[data-testid="assistant-reasoning"]');
                if (element) samples.push((element as HTMLElement).innerText);
            }, 100);
        });
        await page.getByRole("button", { name: "开始思考", exact: true }).click();
        const drawer = page.locator('[data-testid="assistant-reasoning"]');
        await drawer.waitFor({ timeout: 10_000 });
        // 默认折叠：只有标题，思考正文不在 DOM 里。
        const collapsed = await drawer.innerText();
        expect(collapsed).toContain("正在思考…");
        expect(collapsed).not.toContain("先读画布");
        expect(await page.getByText("先读画布上的两个节点").count()).toBe(0);
        expect(await drawer.getByRole("button").getAttribute("aria-expanded")).toBe("false");

        // 即使展开操作晚于原来的固定发包间隔，也必须观察到两次独立渲染。
        await page.waitForTimeout(THINKING_GAP_MS * 2);
        await drawer.getByRole("button").click();
        await page.getByText("先读画布上的两个节点").first().waitFor({ timeout: 10_000 });
        expect(await drawer.innerText()).not.toContain("再看时间线。");
        expect(await page.getByTestId("streaming").innerText()).toBe("true");
        await page.waitForFunction(() => (window as unknown as { reasoningSamples: string[] }).reasoningSamples.some(text => text.includes("先读画布")), undefined, { timeout: 10_000 });
        await page.evaluate(() => fetch("/test/continue-thinking", { method: "POST" }));
        // 第二段思考到达：展开区里能看到增量，而不是一次到位。
        await page.getByText("再看时间线。").first().waitFor({ timeout: 10_000 });
        await waitForReceived(page, "第一段正文。");
        await page.locator(".canvas-assistant-reply").getByText("第一段正文。").waitFor({ timeout: 5_000 });
        expect(await drawer.getByRole("button").getAttribute("aria-expanded")).toBe("true");

        await page.waitForFunction(() => document.querySelector('[data-testid="streaming"]')?.textContent === "false", undefined, { timeout: 10_000 });
        // 回合结束后标题改成「思考过程」，展开状态和内容都保留。
        await page.getByText("现在把结论写下来。").first().waitFor({ timeout: 10_000 });
        const settled = await drawer.innerText();
        expect(settled).toContain("思考过程");
        expect(settled).toContain("先读画布上的两个节点");
        expect(await drawer.getByRole("button").getAttribute("aria-expanded")).toBe("true");

        // 正文与思考分开：正文里没有思考文本，思考区不在正文节点里。
        const reply = await page.evaluate(() => (document.querySelector(".canvas-assistant-reply") as HTMLElement | null)?.innerText || "");
        expect(reply).toContain("第一段正文。第二段正文。");
        expect(reply).not.toContain("先读画布");
        expect(await page.evaluate(() => Boolean(document.querySelector('.canvas-assistant-reply [data-testid="assistant-reasoning"]')))).toBe(false);

        const samples = await page.evaluate(() => [...new Set((window as unknown as { reasoningSamples: string[] }).reasoningSamples)]);
        const bodies = samples.filter(text => text.includes("先读画布"));
        expect(bodies.length).toBeGreaterThan(1);
        expect(bodies.some(text => !text.includes("再看时间线。"))).toBe(true);
        expect(bodies.some(text => text.includes("再看时间线。"))).toBe(true);
        expect(samples.at(-1)).toContain("现在把结论写下来。");
        expect(chatRequests).toBe(requestsBefore + 1);
    } finally { await page.close(); }
}, 60000);

test("宿主把思考清空时面板撤掉旧内容", async () => {
    const page = await browser.newPage();
    const requestsBefore = chatRequests;
    try {
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "清空思考", exact: true }).click();
        const drawer = page.locator('[data-testid="assistant-reasoning"]');
        await drawer.waitFor({ timeout: 10_000 });
        // 宿主发来完整空数组：旧思考立刻撤掉，不留在面板上。
        await drawer.waitFor({ state: "detached", timeout: 10_000 });
        expect(await page.locator('[data-testid="assistant-reasoning"]').count()).toBe(0);
        await page.waitForFunction(() => document.querySelector('[data-testid="streaming"]')?.textContent === "false", undefined, { timeout: 10_000 });
        expect(await page.locator('[data-testid="assistant-reasoning"]').count()).toBe(0);
        expect(chatRequests).toBe(requestsBefore + 1);
    } finally { await page.close(); }
}, 40000);

test("终态权威空思考清掉流里显示过的旧内容", async () => {
    const page = await browser.newPage();
    const requestsBefore = chatRequests;
    try {
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "终态清空", exact: true }).click();
        const drawer = page.locator('[data-testid="assistant-reasoning"]');
        await drawer.waitFor({ timeout: 10_000 });
        await page.waitForFunction(() => document.querySelector('[data-testid="streaming"]')?.textContent === "false", undefined, { timeout: 10_000 });
        // 终态说这一轮没有可读思考：流里那段不能当成有效终态继续显示。
        await drawer.waitFor({ state: "detached", timeout: 10_000 });
        expect(await page.locator('[data-testid="assistant-reasoning"]').count()).toBe(0);
        expect(chatRequests).toBe(requestsBefore + 1);
    } finally { await page.close(); }
}, 40000);

test.each([{ width: 480, height: 560 }, { width: 1280, height: 800 }])("生成中可回看，回复完成后落到完整消息底部 %j", async viewport => {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    try {
        await page.goto(new URL(viewport.width > 800 ? "?page" : "/", server.url).toString());
        await page.getByRole("button", { name: "长回复", exact: true }).click();
        const log = page.getByRole("region", { name: "对话消息", exact: true });
        const jump = page.getByRole("button", { name: "回到最新消息", exact: true });
        await waitForReceived(page, "镜头 26 的分镜详细说明和剪辑要点。");
        await advanceTranscriptPhase(page);
        await waitForReceived(page, "流式补充 18。");
        await advanceTranscriptPhase(page);
        await log.getByRole("heading", { name: "交付清单" }).waitFor();

        await page.getByRole("button", { name: "长回复", exact: true }).click();
        await waitForReceived(page, "镜头 26 的分镜详细说明和剪辑要点。");
        const turns = log.locator(".canvas-assistant-turn");
        const turnGap = () => turns.evaluateAll(([previous, next]) =>
            next.getBoundingClientRect().top - previous.getBoundingClientRect().bottom);
        expect(await turnGap()).toBeGreaterThanOrEqual(56);
        await log.evaluate(node => { node.scrollTop = 56; });
        await jump.waitFor();
        await advanceTranscriptPhase(page);
        await waitForReceived(page, "流式补充 18。");
        expect(await log.evaluate(node => node.scrollTop)).toBe(56);
        expect(await log.locator(".canvas-assistant-reply").count()).toBe(2);

        await advanceTranscriptPhase(page);
        const ending = log.getByText("这就是完整回复的结尾。", { exact: true }).last();
        await log.getByRole("heading", { name: "交付清单" }).nth(1).waitFor();
        expect(await turnGap()).toBeGreaterThanOrEqual(56);
        const [lastLine, viewportBox] = await Promise.all([ending.boundingBox(), log.boundingBox()]);
        expect(lastLine!.y).toBeGreaterThanOrEqual(viewportBox!.y);
        expect(lastLine!.y + lastLine!.height).toBeLessThanOrEqual(viewportBox!.y + viewportBox!.height);
        expect(await log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
        await jump.waitFor({ state: "hidden" });

        await log.evaluate(node => { node.scrollTop = 56; });
        await jump.waitFor();
        expect(await log.evaluate(node => node.scrollTop === 56 && node.clientWidth >= node.scrollWidth)).toBe(true);
    } finally { await page.close(); }
}, 15000);

test.each([{ width: 480, height: 560 }, { width: 1280, height: 800 }])("浏览旧回复时发送新消息会立即滚到对话底部 %j", async viewport => {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    try {
        await page.goto(new URL(viewport.width > 800 ? "?page" : "/", server.url).toString());
        await page.getByRole("button", { name: "长回复", exact: true }).click();
        const log = page.getByRole("region", { name: "对话消息", exact: true });
        await waitForReceived(page, "镜头 26 的分镜详细说明和剪辑要点。");
        await advanceTranscriptPhase(page);
        await waitForReceived(page, "流式补充 18。");
        await advanceTranscriptPhase(page);
        await log.getByRole("heading", { name: "交付清单" }).waitFor();

        await log.evaluate(node => { node.scrollTop = 56; });
        await page.getByRole("button", { name: "回到最新消息" }).waitFor();
        await page.getByRole("textbox", { name: "给助手的消息" }).fill("下一步要做什么");
        await page.getByRole("button", { name: "发送", exact: true }).click();
        const sent = log.getByText("下一步要做什么", { exact: true });
        await sent.waitFor();
        expect(await log.getByText("助手正在处理…", { exact: true }).isVisible()).toBe(true);
        expect(await page.getByText("工作中", { exact: true }).count()).toBe(0);
        expect(await log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(2);
        const [bubble, viewportBox] = await Promise.all([sent.boundingBox(), log.boundingBox()]);
        expect(bubble!.y).toBeGreaterThanOrEqual(viewportBox!.y);
        expect(bubble!.y + bubble!.height).toBeLessThanOrEqual(viewportBox!.y + viewportBox!.height);
    } finally { await page.close(); }
}, 15000);
