import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { chromium, type Browser, type Page } from "playwright";
import { createModelChannel, defaultConfig } from "@/stores/use-config-store";
import { verifyAssistantAttachmentHover, verifyPendingAssistantMedia, verifySentAssistantMedia } from "./fixtures/assistant-attachment-hover";
import { compileAppStyles } from "./helpers/app-styles";

const composerFiles = (page: Page) => page.locator('.canvas-assistant-composer input[type="file"]:not([webkitdirectory])');
const fixtureModelConfig = {
    ...defaultConfig,
    assistantModel: "beeftv::deepseek-v4.1-flash",
    channels: [createModelChannel({
        id: "beeftv", pinned: true, enabled: true, models: ["deepseek-v4.1-flash"],
        modelProfiles: [{ model: "deepseek-v4.1-flash", capability: "text", protocol: "chat-completion" }],
    })],
};

async function chooseAddAction(page: Page, name: string) {
    await page.getByRole("button", { name: "添加素材或技能", exact: true }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
}

let browser: Browser, server: ReturnType<typeof Bun.serve>;
const resources = new Map<string, { bytes: Buffer; kind: string; mimeType: string }>();
const chats: Record<string, any>[] = [], supplements: Record<string, any>[] = [];
const externalConnections: Record<string, any>[] = [];
const undoRequests: Record<string, any>[] = [];
const sessionConfigRequests: Record<string, any>[] = [];
const compactRequests: Record<string, any>[] = [];
const mandateRequests: Record<string, any>[] = [];
let activeMandateRecord: Record<string, any> | null = null;
let serverSessionId = "s1";
let serverThinkingLevel: string | undefined = "low";
let serverContextUsage: Record<string, any> | null = null;
let rejectNextSessionConfig = false;
let rejectNextUndo = false;
let running = false, cancelled = false, nextId = 0, failNextAsset = false;
let activePermissionMode: string | undefined;
let statusPayload: Record<string, any> = { available: true };
let statusCalls = 0, historyCalls = 0;
let holdHistory: (() => Promise<void>) | null = null;
let pausedTurnReason: string | undefined;
let failHistoryStatus = 0;
let sessionSummaries: { sessionId: string; title: string; updatedAt: string; turnCount: number }[] = [];
const uploadKeys: string[] = [];
const uploadMetadata: { name: string; width: string | null; height: string | null; durationMs: string | null }[] = [];
const registeredAssets: Record<string, any>[] = [];
const turns: Record<string, any>[] = [];
let png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl9sAAAAASUVORK5CYII=", "base64");
let wav: Buffer, longWav: Buffer, video: Buffer, jpeg: Buffer;
const mediaRequests: { path: string; token: string | null }[] = [];
let holdFirstPreview = true, releaseFirstPreview: (() => void) | null = null;
let markFirstPreviewStarted!: () => void;
const firstPreviewStarted = new Promise<void>(resolve => { markFirstPreviewStarted = resolve; });
const selectedSkill = { skillId: "story", versionId: "story-v1", contentHash: "a".repeat(64), skillName: "分镜", version: "1.0", status: 1, isAdded: true };
let installedSkills = [selectedSkill];
const skillInstalls: { sourceType: string; isPrivate: string; fileName: string }[] = [];
beforeAll(async () => {
    const generate = (source: string, args: string[]) =>
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, ...args, "pipe:1"]);
    wav = generate("sine=frequency=440:sample_rate=24000:duration=0.25", ["-f", "wav"]);
    longWav = generate("sine=frequency=440:sample_rate=24000:duration=12", ["-f", "wav"]);
    video = generate("testsrc2=s=64x48:r=24:d=3", ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"]);
    png = generate("color=blue:s=64x48", ["-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-c:v", "png"]);
    jpeg = generate("color=blue:s=64x48", ["-frames:v", "1", "-threads", "1", "-f", "image2pipe", "-c:v", "mjpeg"]);
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/assistant-input-harness.tsx"], target: "browser", define: {
        "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"', "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
        "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"', "process.env.NODE_ENV": '"production"',
    }, plugins: [{ name: "test-source", setup(builder) {
        builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
        builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
        builder.onResolve({ filter: /^@\// }, args => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
    } }] });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find(output => output.path.endsWith(".js"))!.text();
    const css = await compileAppStyles([await build.outputs.find(output => output.path.endsWith(".css"))?.text() || ""]);
    const ok = (data: unknown) => Response.json({ code: 0, data });
    server = Bun.serve({ port: 0, async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/harness.js") return new Response(js, { headers: { "content-type": "application/javascript" } });
        if (pathname === "/harness.css") return new Response(css, { headers: { "content-type": "text/css" } });
        if (pathname === "/api/workspace/model-config") return ok({ config: fixtureModelConfig, revision: 1 });
        if (pathname === "/api/agent-clients" && req.method === "POST") {
            externalConnections.push(await req.json());
            return ok({ client: { id: "external-fixture", kind: "codex", label: "Codex", mode: "read-write" }, setup: { kind: "codex", title: "Codex", command: "beeftv connect fixture-only" } });
        }
        if (pathname === "/api/resources" && req.method === "POST") {
            uploadKeys.push(req.headers.get("X-Idempotency-Key") || "");
            const form = await req.formData(), file = form.get("file") as File, kind = String(form.get("kind"));
            uploadMetadata.push({ name: file.name, width: form.get("width") as string | null, height: form.get("height") as string | null, durationMs: form.get("durationMs") as string | null });
            const id = "r" + (++nextId); resources.set(id, { bytes: Buffer.from(await file.arrayBuffer()), kind, mimeType: file.type });
            // The real local resource service can omit dimensions/duration in a ready receipt.
            return ok({ resource: { id, status: "ready", kind, mimeType: file.type, size: file.size } });
        }
        if (pathname.startsWith("/api/resources/") && pathname.endsWith("/file")) {
            mediaRequests.push({ path: new URL(req.url).pathname + new URL(req.url).search, token: req.headers.get("X-Desktop-Token") });
            if (req.headers.get("X-Desktop-Token") !== "synthetic-desktop-preview") return Response.json({ code: 403 }, { status: 403 });
            if (holdFirstPreview && pathname.includes("/r1/")) { holdFirstPreview = false; await new Promise<void>(resolve => { releaseFirstPreview = resolve; markFirstPreviewStarted(); }); }
            const file = resources.get(pathname.split("/")[3]) || { bytes: png, mimeType: "image/png" };
            return new Response(file.bytes, { headers: { "content-type": file.mimeType } });
        }
        if (/^\/api\/resources\/[^/]+$/.test(pathname)) {
            const id = pathname.split("/")[3], file = resources.get(id);
            return ok({ resource: { id, status: "ready", provider: "local", kind: file?.kind || "video", playbackStatus: file?.kind === "video" ? "ready" : "none" } });
        }
        if (pathname.startsWith("/api/assets/") && req.method === "PUT") {
            if (failNextAsset) { failNextAsset = false; return Response.json({ code: 500, message: "素材登记失败" }, { status: 500 }); }
            const body = await req.json();
            registeredAssets.push(body.asset);
            return ok({ asset: { id: body.asset.id } });
        }
        if (pathname === "/api/assets" && req.method === "GET") {
            const assets = registeredAssets;
            return ok({ assets, page: 1, pageSize: 100, total: assets.length, hasMore: false });
        }
        if (pathname.endsWith("/skills/install")) {
            const form = await req.formData();
            skillInstalls.push({ sourceType: String(form.get("sourceType")), isPrivate: String(form.get("isPrivate")), fileName: (form.get("file") as File).name });
            const skill = { ...selectedSkill, skillId: "coffee", skillName: "咖啡审片", versionId: "coffee-v2", version: "2.0", contentHash: "b".repeat(64) };
            installedSkills = [skill];
            return ok({ skill });
        }
        if (pathname.endsWith("/skills/added")) return ok({ skills: installedSkills });
        if (pathname.endsWith("/assistant/ui-session")) return ok({ token: "synthetic-only", expiresAt: new Date(Date.now() + 1800000).toISOString() });
        if (pathname.endsWith("/assistant/status")) { statusCalls += 1; return ok(statusPayload); }
        if (pathname.endsWith("/assistant/sessions") && req.method === "GET") return ok({ currentSessionId: "s1", sessions: sessionSummaries });
        if (pathname.includes("/assistant/sessions/") && req.method === "DELETE") {
            const deletedId = decodeURIComponent(pathname.split("/").pop() || "");
            sessionSummaries = sessionSummaries.filter(item => item.sessionId !== deletedId);
            return ok({ deleted: true, sessionId: deletedId, currentSessionId: "s1" });
        }
        if (pathname.endsWith("/assistant/history")) {
            historyCalls += 1;
            if (holdHistory) await holdHistory();
            if (failHistoryStatus > 0) {
                return Response.json({ code: failHistoryStatus, reason: "host_unreachable", msg: "host unreachable" }, { status: failHistoryStatus });
            }
            return ok({
                sessionId: serverSessionId,
                turns,
                ...(serverThinkingLevel ? { thinkingLevel: serverThinkingLevel } : {}),
                ...(serverContextUsage ? { contextUsage: serverContextUsage } : {}),
                ...(activeMandateRecord ? { activeMandate: activeMandateRecord } : {}),
                ...(pausedTurnReason ? { pausedTurnReason } : {}),
                active: running && !cancelled ? { turnId: "busy", userText: "继续创作", permissionMode: activePermissionMode, selectedNodeIds: [], attachments: [], skills: [], supplements: [], status: "running", createdAt: "2026-10-08" } : null,
            });
        }
        if (pathname.endsWith("/assistant/session-config") && req.method === "POST") {
            const body = await req.json();
            sessionConfigRequests.push(body);
            if (rejectNextSessionConfig) {
                rejectNextSessionConfig = false;
                return Response.json({ code: 503, reason: "host_unreachable" }, { status: 503 });
            }
            if (typeof body.thinkingLevel === "string") serverThinkingLevel = body.thinkingLevel;
            return ok({ sessionId: body.sessionId || serverSessionId, thinkingLevel: serverThinkingLevel, ...(serverContextUsage ? { contextUsage: serverContextUsage } : {}) });
        }
        if (pathname.endsWith("/assistant/compact") && req.method === "POST") {
            const body = await req.json();
            compactRequests.push(body);
            if (serverContextUsage) {
                serverContextUsage = { ...serverContextUsage, estimatedTokens: 16000, percent: 8 };
            }
            return ok({ sessionId: body.sessionId || serverSessionId, compacted: true, entryId: 12, thinkingLevel: serverThinkingLevel, ...(serverContextUsage ? { contextUsage: serverContextUsage } : {}) });
        }
        if (pathname.endsWith("/assistant/mandates") && req.method === "POST") {
            const body = await req.json();
            mandateRequests.push({ method: "POST", body });
            activeMandateRecord = {
                id: "m-" + mandateRequests.length,
                canvasId: body.canvasId || "input-canvas",
                sessionId: body.sessionId || serverSessionId,
                status: "active",
                maxAmountCny: Number(body.maxAmountCny) || 50,
                spentAmountCny: 0,
                reservedAmountCny: 0,
                remainingCny: Number(body.maxAmountCny) || 50,
                maxUnquotedCount: Number(body.maxUnquotedCount) || 0,
                usedUnquotedCount: 0,
                allowedKinds: ["image", "video", "audio"],
                approvedBy: "ui",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            };
            return ok({ mandate: activeMandateRecord });
        }
        if (pathname.includes("/assistant/mandates/") && pathname.endsWith("/revoke") && req.method === "POST") {
            mandateRequests.push({ method: "REVOKE", path: pathname });
            activeMandateRecord = null;
            return ok({ revoked: true });
        }
        if (pathname.endsWith("/assistant/mandates") && req.method === "GET") {
            return ok({ activeMandate: activeMandateRecord });
        }
        if (pathname.endsWith("/assistant/steer")) { supplements.push(await req.json()); return ok({ accepted: true }); }
        if (pathname.endsWith("/assistant/cancel")) { cancelled = true; running = false; return ok({ accepted: true }); }
        if (pathname.includes("/assistant/turns/") && pathname.endsWith("/undo")) {
            undoRequests.push(await req.json());
            if (rejectNextUndo) { rejectNextUndo = false; return Response.json({ code: 409, reason: "canvas_changed_since_turn" }, { status: 409 }); }
            return ok({ revision: 3 });
        }
        if (pathname.endsWith("/assistant/turns") && req.method === "POST") {
            const body = await req.json(); chats.push(body);
            const mainChange = { revisionBefore: 1, revisionAfter: 2, createdNodeIds: ["main-new"], updatedNodeIds: [], deletedNodeIds: ["gone"], createdEdgeIds: [], deletedEdgeIds: ["old-edge"] };
            const change = body.message === "改两个画布" ? { ...mainChange, canvasChanges: [
                { ...mainChange, canvasId: "input-canvas", operationIds: ["op1"] },
                { revisionBefore: 4, revisionAfter: 5, createdNodeIds: ["other-new"], updatedNodeIds: [], createdEdgeIds: [], timelineUpdated: true, canvasId: "other-canvas", operationIds: ["op2"] },
            ] } : null;
            const turn = { turnId: "t" + chats.length, requestId: body.requestId, sessionId: body.sessionId || serverSessionId, userText: body.message, permissionMode: body.permissionMode, selectedNodeIds: [], reply: "已读取提供的参考素材。", attachments: body.attachments, skills: body.skills,
                toolCalls: [], proposals: [], change, error: null, cancelled: false, createdAt: "2026-10-08" };
            turns.push(turn);
            return ok({ admitted: true, sessionId: turn.sessionId, turnId: turn.turnId, requestId: body.requestId, status: "settled", record: { type: "turn_end", ...turn } });
        }
        if (pathname.startsWith("/api/")) return ok({});
        return new Response('<html><meta name="viewport" content="width=device-width"><style>:root{--background:#fff;--foreground:#222;--muted:#f4f4f4;--muted-foreground:#666;--border:#ddd;--card:#fff;--fs-body:14px}*{box-sizing:border-box}body{margin:0}</style><link rel="stylesheet" href="/harness.css"><div id="root"></div><script type="module" src="/harness.js"></script></html>', { headers: { "content-type": "text/html" } });
    } });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((item): item is string => Boolean(item && existsSync(item)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);
afterAll(async () => { await browser?.close(); server?.stop(true); });
beforeEach(() => {
    registeredAssets.length = 0;
    statusPayload = { available: true };
    statusCalls = 0;
    historyCalls = 0;
    holdHistory = null;
    pausedTurnReason = undefined;
    failHistoryStatus = 0;
    sessionSummaries = [];
    sessionConfigRequests.length = 0;
    compactRequests.length = 0;
    serverSessionId = "s1";
    serverThinkingLevel = "low";
    serverContextUsage = null;
    rejectNextSessionConfig = false;
});

test("canvas Agent shares the composer and keeps toolbar actions reachable at narrow and desktop widths", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
    try {
        await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
        const panel = page.locator('.canvas-assistant-panel[data-layout="sidebar"]');
        const editor = panel.getByRole("textbox", { name: "给助手的消息" });
        const actionGroup = panel.getByRole("group", { name: "创作快捷操作" });
        await actionGroup.waitFor();
        expect(await panel.locator("header button").all()).toHaveLength(2);
        const more = panel.getByRole("button", { name: "Agent 更多操作" });
        await more.click();
        for (const name of ["新对话", "创作设定集", "技能市场"]) {
            await page.getByRole("menuitem", { name }).waitFor();
        }
        await more.click();
        await actionGroup.getByRole("button", { name: "整理画布" }).click();
        expect(await editor.innerText()).toContain("整理画布并按顺序连线");
        await editor.fill("保留我的草稿");
        await actionGroup.getByRole("button", { name: "导演风格" }).click();
        await page.getByRole("menuitem", { name: "电影实拍动作" }).click();
        await page.getByRole("button", { name: "保留原文并追加" }).click();
        expect(await editor.innerText()).toContain("保留我的草稿");
        expect((await editor.innerText()).length).toBeGreaterThan("保留我的草稿".length);

        for (const width of [390, 1100]) {
            await page.setViewportSize({ width, height: 820 });
            const toolbar = panel.locator(".canvas-assistant-composer-bar");
            const controls = await toolbar.getByRole("button").evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().toJSON()));
            expect(controls).toHaveLength(4);
            expect(Math.max(...controls.map(rect => rect.top))).toBeLessThan(Math.min(...controls.map(rect => rect.bottom)));
            await chooseAddAction(page, "技能");
            const skills = page.getByRole("group", { name: "已安装技能" });
            await skills.waitFor();
            const menuBounds = (await skills.boundingBox())!;
            expect(menuBounds.x).toBeGreaterThanOrEqual(0);
            expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(width);
            await page.keyboard.press("Escape");
            await skills.waitFor({ state: "hidden" });
        }
        expect(chats).toHaveLength(0);
    } finally {
        await page.close();
    }
});

test("real Sidebar handles media references, legacy drafts, attachment-only sends and busy supplements", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } }); await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('button[aria-label="添加素材或技能"]')?.disabled === false);
    await composerFiles(page).setInputFiles({ name: "portrait.jpg", mimeType: "image/jpeg", buffer: jpeg });
    const portrait = page.getByRole("button", { name: "引用 图片 1 · portrait.jpg", exact: true });
    await firstPreviewStarted;
    expect(releaseFirstPreview).not.toBeNull(); releaseFirstPreview!();
    const preview = await portrait.elementHandle();
    await page.waitForFunction(button => button?.querySelector("img")?.naturalWidth === 64, preview);
    await portrait.hover();
    const hoverImage = page.locator('.ant-popover:visible img[alt="portrait.jpg"]');
    await hoverImage.waitFor();
    expect((await hoverImage.boundingBox())!.y).toBeLessThan((await portrait.boundingBox())!.y);
    expect(await hoverImage.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(64);
    expect(mediaRequests.some(item => item.token === "synthetic-desktop-preview" && item.path.includes("proxy=1"))).toBe(true);
    expect(await page.getByRole("button", { name: /预览与设置/u }).count()).toBe(0);
    expect(await page.getByRole("combobox", { name: "portrait.jpg 的用途" }).count()).toBe(0);
    await chooseAddAction(page, "技能"); await page.getByRole("button", { name: "分镜", exact: true }).click();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("已读取提供的参考素材。", { exact: true }).waitFor();
    expect(chats[0]?.message).toBe(""); expect(chats[0]?.attachments[0]?.assetId).toBeDefined();
    expect(chats[0]?.references).toEqual([{ kind: "asset", id: chats[0]?.attachments[0]?.assetId }]);
    expect(chats[0]?.skills).toEqual([{ skillId: "story", versionId: "story-v1", contentHash: "a".repeat(64) }]);
    await page.evaluate(bytes => { const transfer = new DataTransfer(); transfer.items.add(new File([new Uint8Array(bytes)], "paste.png", { type: "image/png" })); document.querySelector('.canvas-assistant-composer')!.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: transfer })); }, [...png]);
    const pastedImage = page.getByRole("button", { name: "引用 图片 1 · paste.png", exact: true });
    await page.evaluate(bytes => { const transfer = new DataTransfer(); transfer.items.add(new File([new Uint8Array(bytes)], "motion.mp4", { type: "video/mp4" })); document.querySelector('.canvas-assistant-composer')!.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: transfer })); }, [...video]);
    const pastedVideo = page.getByRole("button", { name: /^引用 视频 [12] · motion\.mp4$/u });
    await page.waitForFunction(button => (button?.querySelector("img")?.naturalWidth ?? 0) > 0, await pastedVideo.elementHandle(), { timeout: 10000 });
    for (const tile of [pastedImage, pastedVideo]) {
        const box = (await tile.boundingBox())!;
        expect(box.width).toBe(box.height);
        expect(box.height).toBeLessThanOrEqual(72);
        expect(box.y + box.height).toBeLessThanOrEqual((await page.getByRole("textbox", { name: "给助手的消息" }).boundingBox())!.y);
    }
    const removeImage = page.getByRole("button", { name: "移除 paste.png", exact: true });
    const removeVideo = page.getByRole("button", { name: "移除 motion.mp4", exact: true });
    const opacity = (button: typeof removeImage) => button.evaluate(el => getComputedStyle(el).opacity);
    await page.mouse.move(0, 0);
    expect(await opacity(removeImage)).toBe("0");
    await verifyAssistantAttachmentHover(page, pastedVideo, "motion.mp4");
    await pastedVideo.hover();
    expect(await opacity(removeVideo)).toBe("1");
    expect(await opacity(removeImage)).toBe("0");
    await pastedImage.hover();
    expect(await opacity(removeVideo)).toBe("0");
    await page.mouse.move(0, 0);
    await pastedImage.focus();
    await page.keyboard.press("Tab");
    expect(await removeImage.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await opacity(removeImage)).toBe("1");
    await page.keyboard.press("Enter");
    await pastedImage.waitFor({ state: "hidden" });
    await page.evaluate(bytes => { const transfer = new DataTransfer(); transfer.items.add(new File([new Uint8Array(bytes)], "drop.png", { type: "image/png" })); document.querySelector('.canvas-assistant-composer')!.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer })); }, [...png]);
    const droppedImage = page.getByRole("button", { name: "引用 图片 2 · drop.png", exact: true });
    await page.getByRole("textbox", { name: "给助手的消息" }).fill("@");
    await page.locator("[data-canvas-resource-mention-menu]").getByRole("button", { name: /图片 2.*drop.png/ }).click();
    await page.locator('[data-mention-token]').filter({ hasText: "图片 2" }).waitFor();
    await droppedImage.hover();
    await page.getByRole("button", { name: "移除 drop.png", exact: true }).click();
    await droppedImage.waitFor({ state: "hidden" });
    expect(await page.locator('[data-mention-token]').count()).toBe(0);
    const editor = page.getByRole("textbox", { name: "给助手的消息" });
    await editor.fill("按这个镜头 @");
    await editor.press("Escape");
    await pastedVideo.click();
    const mention = editor.locator("[data-mention-token]");
    await mention.waitFor({ timeout: 4000 });
    expect(await mention.textContent()).toBe("@视频 1");
    const token = await mention.getAttribute("data-mention-token");
    expect(await page.getByRole("dialog", { name: "motion.mp4" }).count()).toBe(0);
    await page.waitForFunction(async reference => (await (window as any).assistantInputFixture.draft())?.text.includes(reference), token);
    await page.evaluate(async () => {
        const fixture = (window as any).assistantInputFixture;
        const draft = await fixture.draft();
        const legacyVideo = draft.attachments.find((item: { kind: string }) => item.kind === "video");
        Object.assign(legacyVideo, { purpose: "motion", start: 5, end: 1 });
        await fixture.writeDraft(draft);
    });
    await page.reload();
    await mention.waitFor();
    await pastedVideo.hover();
    expect(await page.getByRole("button", { name: /预览与设置/u }).count()).toBe(0);
    expect(await page.getByRole("spinbutton", { name: "motion.mp4 结束秒" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "发送", exact: true }).isEnabled()).toBe(true);
    await chooseAddAction(page, "引用画布素材"); await page.getByRole("button", { name: "画布人像", exact: true }).click();
    await verifyPendingAssistantMedia(page);
    await page.waitForFunction(() => document.querySelectorAll('.canvas-assistant-log .canvas-assistant-reply').length === 2);
    await verifySentAssistantMedia(page);
    const referencedVideo = chats[1]?.attachments.find((item: any) => item.name === "motion.mp4");
    expect(referencedVideo).toMatchObject({ purpose: "analysis" });
    expect(referencedVideo.start).toBeUndefined();
    expect(referencedVideo.end).toBeUndefined();
    expect(token).toBe(`@[attachment:${referencedVideo.resourceId}:${referencedVideo.assetId}]`);
    expect(chats[1]?.message).toBe(`按这个镜头 ${token}`);
    expect(await page.locator(".canvas-assistant-user").filter({ hasText: "按这个镜头 @视频 1" }).count()).toBe(1);
    expect(chats[1]?.attachments.some((item: any) => item.nodeId === "n1" && item.resourceId === "existing")).toBe(true);
    running = true; await page.reload(); await page.getByRole("button", { name: "停止", exact: true }).waitFor();
    await composerFiles(page).setInputFiles({ name: "beat.wav", mimeType: "audio/wav", buffer: wav });
    await page.getByRole("combobox", { name: "beat.wav 的用途" }).waitFor();
    await page.waitForFunction(() => { const audio = document.querySelector<HTMLAudioElement>('audio[aria-label="beat.wav"]'); return audio?.src.startsWith("blob:") && audio.readyState >= 1; });
    expect(mediaRequests.every(item => item.token === "synthetic-desktop-preview")).toBe(true);
    await page.getByRole("combobox", { name: "beat.wav 的用途" }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').getByText("声音参考", { exact: true }).waitFor();
    const audioPurposes = await (await page.waitForFunction(() => { const labels = [...document.querySelectorAll(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content")].map(item => item.textContent); return labels.length === 3 ? labels : null; })).jsonValue();
    expect(audioPurposes).toEqual(["仅分析", "节奏参考", "声音参考"]);
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').getByText("声音参考", { exact: true }).click();
    await composerFiles(page).setInputFiles({ name: "supplement.mp4", mimeType: "video/mp4", buffer: video });
    await page.getByRole("button", { name: "引用 视频 1 · supplement.mp4" }).waitFor();
    await page.getByRole("button", { name: /^补\s*充$/ }).click({ timeout: 8000 }).catch(async error => { throw new Error(error.message + " UI " + await page.locator('body').innerText()); }); await page.getByText("助手已收到补充要求。", { exact: true }).waitFor({ timeout: 8000 });
    expect(supplements).toHaveLength(1); expect(supplements[0]?.message).toBe(""); expect(supplements[0]?.attachments[0]?.kind).toBe("audio"); expect(supplements[0]?.attachments[0]?.purpose).toBe("sound");
    expect(chats).toHaveLength(2);
    running = false;
    turns.push({ turnId: "busy", userText: "继续创作", selectedNodeIds: [], reply: "补充的音频已加入本次创作。", attachments: [], skills: [], supplements: [], supplementInputs: supplements.map(item => ({ message: item.message, attachments: item.attachments, skills: item.skills })), toolCalls: [], proposals: [], change: null, error: null, cancelled: false, createdAt: "2026-10-08" });
    await page.getByText("补充的音频已加入本次创作。", { exact: true }).waitFor({ timeout: 8000 });
    await page.locator(".canvas-assistant-supplement").getByRole("img", { name: "预览 supplement.mp4", exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "停止", exact: true }).count()).toBe(0);
    expect(chats).toHaveLength(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.close();
    // 这条用例串了文件、粘贴、拖放和草稿恢复；机器繁忙时 30 秒会不够，超时会被 bun 杀掉
    // 共享浏览器，连累同文件其余用例，所以和其他重用例一样给 60 秒。
}, 60000);

test("asset registration failure remains unsent; explicit upload retry keeps its idempotency key and invalid range blocks send", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('button[aria-label="添加素材或技能"]')?.disabled === false);
    const before = chats.length, firstKey = uploadKeys.length;
    failNextAsset = true;
    await composerFiles(page).setInputFiles({ name: "retry.png", mimeType: "image/png", buffer: png });
    await page.getByRole("button", { name: "重试上传", exact: true }).waitFor();
    expect(await page.evaluate(() => (window as any).assistantInputFixture.assets())).toEqual([]);
    expect(await page.evaluate(() => (window as any).assistantInputFixture.libraryInvalidated())).toBe(false);
    expect(await page.getByRole("button", { name: "发送", exact: true }).isDisabled()).toBe(true);
    expect(chats).toHaveLength(before);
    await page.getByRole("button", { name: "重试上传", exact: true }).click();
    await page.getByRole("button", { name: "引用 图片 1 · retry.png", exact: true }).waitFor();
    expect(uploadKeys[firstKey]).not.toBe(""); expect(uploadKeys[firstKey + 1]).toBe(uploadKeys[firstKey]);
    await composerFiles(page).setInputFiles({ name: "range.wav", mimeType: "audio/wav", buffer: wav });
    await page.getByRole("spinbutton", { name: "range.wav 结束秒" }).fill("3");
    await page.getByText("结束时间超过素材时长", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "发送", exact: true }).isDisabled()).toBe(true);
    expect(chats).toHaveLength(before);
    await page.waitForFunction(async () => (await (window as any).assistantInputFixture.draft())?.attachments.some((item: any) => item.name === "range.wav" && item.end === 3));
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open("beeftv-assistant-input");
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
            const database = opening.result, transaction = database.transaction("drafts", "readwrite"), store = transaction.objectStore("drafts");
            const read = store.get("guest:input-canvas");
            read.onsuccess = () => { const draft = read.result; draft.attachments.find((item: { kind: string }) => item.kind === "audio").purpose = "first-frame"; store.put(draft, "guest:input-canvas"); };
            transaction.oncomplete = () => { database.close(); resolve(); };
            transaction.onerror = () => reject(transaction.error);
        };
    }));
    await page.reload();
    const legacy = page.locator('.canvas-assistant-attachment').filter({ hasText: "range.wav" });
    await legacy.locator('.ant-select').getByText("首帧", { exact: true }).waitFor({ timeout: 4000 }).catch(async error => { throw new Error(error.message + " UI " + await page.locator("body").innerText()); });
    expect(await legacy.locator('.ant-select').innerText()).toBe("首帧");
    await page.getByRole("combobox", { name: "range.wav 的用途" }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').getByText("声音参考", { exact: true }).waitFor();
    expect(await (await page.waitForFunction(() => { const labels = [...document.querySelectorAll(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content")].map(item => item.textContent); return labels.length === 3 ? labels : null; })).jsonValue()).toEqual(["仅分析", "节奏参考", "声音参考"]);
    await page.getByRole("combobox", { name: "range.wav 的用途" }).press("Escape");
    await page.waitForFunction(async () => (await (window as any).assistantInputFixture.draft())?.attachments.some((item: any) => item.name === "range.wav" && item.purpose === "first-frame"));
    expect(await legacy.locator('.ant-select').innerText()).toBe("首帧");
    await page.close();
}, 15000);

test("native-local Sidebar publishes accepted uploads for immediate @ reuse, and removal preserves ownership", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('button[aria-label="添加素材或技能"]')?.disabled === false);
    expect(await page.evaluate(() => (window as any).assistantInputFixture.nativeLocal())).toBe(true);
    await composerFiles(page).setInputFiles({ name: "reuse.jpg", mimeType: "image/jpeg", buffer: jpeg });
    await page.getByRole("button", { name: "引用 图片 1 · reuse.jpg", exact: true }).waitFor();
    const registered = await page.evaluate(() => (window as any).assistantInputFixture.assets());
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({ title: "reuse.jpg", kind: "image" });
    expect(registered[0].data).toMatchObject({ width: 64, height: 48 });
    expect(registeredAssets.find(asset => asset.id === registered[0].id)?.data).toEqual(registered[0].data);
    expect(uploadMetadata.find(upload => upload.name === "reuse.jpg")).toMatchObject({ width: "64", height: "48" });
    expect(await page.evaluate(() => (window as any).assistantInputFixture.libraryInvalidated())).toBe(true);
    await page.getByRole("button", { name: "引用 图片 1 · reuse.jpg", exact: true }).hover();
    await page.getByRole("button", { name: "移除 reuse.jpg", exact: true }).click();
    expect(await page.evaluate(() => (window as any).assistantInputFixture.assets())).toEqual(registered);
    await page.getByRole("textbox", { name: "给助手的消息" }).fill("@reuse");
    await page.locator('.canvas-resource-mention-item').getByText("reuse.jpg", { exact: true }).click();
    const before = chats.length;
    const sent = page.waitForResponse(response => response.url().endsWith("/assistant/turns"));
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await sent;
    await page.getByText("已读取提供的参考素材。", { exact: true }).last().waitFor();
    expect(chats).toHaveLength(before + 1);
    expect(chats[before]?.message).toContain(`@[asset:${registered[0].id}]`);
    expect(chats[before]?.references).toEqual([{ kind: "asset", id: registered[0].id }]);
    expect(chats[before]?.attachments).toBeUndefined();

    await page.close();
}, 15000);

test("missing resource duration is recovered from a real twelve-second WAV for registration, draft and range validation", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('button[aria-label="添加素材或技能"]')?.disabled === false);
    await composerFiles(page).setInputFiles({ name: "twelve-seconds.wav", mimeType: "audio/wav", buffer: longWav });
    await page.getByRole("combobox", { name: "twelve-seconds.wav 的用途" }).waitFor();
    await page.waitForFunction(async () => (await (window as any).assistantInputFixture.draft())?.attachments.some((item: any) => item.name === "twelve-seconds.wav" && item.durationMs === 12000));
    expect(uploadMetadata.find(upload => upload.name === "twelve-seconds.wav")?.durationMs).toBe("12000");
    const draft = await page.evaluate(() => (window as any).assistantInputFixture.draft());
    expect(draft.attachments[0].durationMs).toBe(12000);
    expect(registeredAssets.find(asset => asset.title === "twelve-seconds.wav")?.data.durationMs).toBe(12000);
    expect((await page.evaluate(() => (window as any).assistantInputFixture.assets()))[0].data.durationMs).toBe(12000);
    const before = chats.length;
    await page.getByRole("spinbutton", { name: "twelve-seconds.wav 结束秒" }).fill("12.1");
    await page.getByText("结束时间超过素材时长", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "发送", exact: true }).isDisabled()).toBe(true);
    expect(chats).toHaveLength(before);
    await page.close();
}, 15000);

test("a running Agent can revoke its budget without unlocking execution settings", async () => {
    running = false; cancelled = false; activeMandateRecord = null;
    const page = await browser.newPage();
    const execution = page.getByRole("button", { name: "执行模式", exact: true });
    try {
        await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
        await execution.click();
        await page.getByRole("button", { name: /预算内自动执行/ }).click();
        await page.getByRole("button", { name: "¥50", exact: true }).click();
        await execution.getByText("自动 · 余 ¥50", { exact: true }).waitFor();
        const mandateId = activeMandateRecord?.id;

        running = true;
        activePermissionMode = "full-access";
        await page.reload();
        const stop = page.getByRole("button", { name: "停止", exact: true });
        await stop.waitFor();
        await execution.click();
        const revoke = page.getByRole("button", { name: "撤销预算包", exact: true });
        await revoke.waitFor();
        expect(await revoke.isEnabled()).toBe(true);
        expect(await page.getByRole("button", { name: "¥50", exact: true }).isDisabled()).toBe(true);
        expect(await page.getByRole("button", { name: "当前画布", exact: true }).isDisabled()).toBe(true);
        await revoke.click();
        await execution.getByText("生成前询问", { exact: true }).waitFor();
        expect(mandateRequests.at(-1)).toMatchObject({ method: "REVOKE", path: `/api/assistant/mandates/${mandateId}/revoke` });
        expect(await stop.isVisible()).toBe(true);
    } finally {
        running = false;
        activePermissionMode = undefined;
        activeMandateRecord = null;
        await page.close();
    }
}, 12000);

test("permission choices persist; trusted active mode locks the turn and supplements cannot elevate it", async () => {
    running = false; cancelled = false; activeMandateRecord = null;
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    const execution = page.getByRole("button", { name: "执行模式", exact: true });
    const scope = page.getByRole("group", { name: "可修改的画布" });
    const current = scope.getByRole("button", { name: "当前画布" });
    const all = scope.getByRole("button", { name: "所有画布" });
    const openExecution = async () => {
        await execution.click();
        await scope.waitFor();
    };
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await openExecution();
    expect(await current.getAttribute("aria-pressed")).toBe("true");
    expect(await execution.innerText()).toBe("生成前询问");
    await all.click();
    expect(await all.getAttribute("aria-pressed")).toBe("true");
    expect(await execution.innerText()).toBe("生成前询问");
    await page.getByRole("textbox", { name: "给助手的消息" }).fill("查看全部项目");
    const sent = page.waitForResponse(response => response.url().endsWith("/assistant/turns"));
    await page.getByRole("button", { name: "发送", exact: true }).click(); await sent;
    expect(chats.at(-1)?.permissionMode).toBe("full-access");
    await page.reload();
    await openExecution();
    expect(await all.getAttribute("aria-pressed")).toBe("true");
    activePermissionMode = "read-only"; running = true;
    await page.reload(); await page.getByRole("button", { name: "停止", exact: true }).waitFor();
    expect(await execution.innerText()).toContain("仅查看");
    await openExecution();
    expect(await all.isDisabled()).toBe(true);
    expect(await current.isDisabled()).toBe(true);
    await page.getByText("本轮权限已固定，结束后可更改", { exact: true }).waitFor();
    await page.getByRole("textbox", { name: "给助手的消息" }).fill("继续分析");
    const supplemented = page.waitForResponse(response => response.url().endsWith("/assistant/steer"));
    await page.getByRole("button", { name: /^补\s*充$/ }).click(); await supplemented;
    expect(supplements.at(-1)?.permissionMode).toBeUndefined();
    activePermissionMode = undefined;
    await page.reload(); await page.getByRole("button", { name: "停止", exact: true }).waitFor();
    await openExecution();
    expect(await current.getAttribute("aria-pressed")).toBe("true"); // Legacy active turns keep their original scope.
    expect(await all.isDisabled()).toBe(true);
    running = false;
    await page.reload();
    await openExecution();
    expect(await all.getAttribute("aria-pressed")).toBe("true");
    await execution.click();
    // 助手侧栏有 220ms 的进场位移动画，动画期间页面会短暂比视口宽；这里等它出现并停稳，
    // 断言的是稳定后的布局，不会因为恰好取到动画中间一帧而失败。
    await page.waitForFunction(() => {
        const sidebars = [...document.querySelectorAll(".canvas-assistant-sidebar")];
        return sidebars.length > 0 && sidebars.every(el => el.getAnimations().every(animation => animation.playState !== "running"));
    }, { timeout: 5000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: "/tmp/beeftv-assistant-permissions-390.png" });
    await page.close();
}, 20000);

test("external Agent connection has no permission chooser and submits only the client kind", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.getByRole("button", { name: "连接外部 Agent", exact: true }).click();
    const panel = page.locator(".agent-connect-panel");
    await panel.getByText("连接后可以在 Codex 中操作画布。付费生成受 qisiTV 的外部工具设置限制。", { exact: true }).waitFor();
    expect(await panel.getByRole("radio").count()).toBe(0);
    const connected = page.waitForResponse(response => response.url().endsWith("/agent-clients"));
    await panel.getByRole("button", { name: "生成连接配置", exact: true }).click(); await connected;
    expect(externalConnections.at(-1)).toEqual({ kind: "codex" });
    await panel.getByRole("status").filter({ hasText: "等待工具连接" }).waitFor();
    await page.screenshot({ path: "/tmp/beeftv-external-agent-connect.png" });
    await page.close();
}, 15000);

test("cross-canvas receipts report every target and one atomic undo refreshes all canvases only after success", async () => {
    running = false;
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.getByRole("button", { name: "执行模式", exact: true }).click();
    await page.getByRole("button", { name: "所有画布", exact: true }).click();
    await page.getByRole("textbox", { name: "给助手的消息" }).fill("改两个画布");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("修改了 2 个画布，新建 2 个节点，删除 1 个节点，删除 1 条线，修改时间线", { exact: true }).waitFor();
    await page.getByText("撤销会恢复这 2 个画布本轮的全部改动。", { exact: true }).waitFor();
    expect(await page.evaluate(() => (window as any).assistantInputFixture.changedCanvases())).toEqual(["input-canvas", "other-canvas"]);
    await page.getByRole("button", { name: "在画布上查看", exact: true }).click();
    expect(await page.evaluate(() => (window as any).assistantInputFixture.locatedNodes())).toEqual([["main-new"]]);
    const before = undoRequests.length;
    rejectNextUndo = true;
    await page.getByRole("button", { name: "撤销这一轮", exact: true }).click();
    await page.getByText("其中一个画布后来又改过，这一轮未撤销。", { exact: true }).waitFor();
    expect(undoRequests).toHaveLength(before + 1);
    expect(await page.evaluate(() => (window as any).assistantInputFixture.changedCanvases())).toEqual(["input-canvas", "other-canvas"]);
    await page.getByRole("button", { name: "撤销这一轮", exact: true }).click();
    await page.getByText("已撤销这一轮全部画布改动", { exact: true }).waitFor();
    expect(undoRequests).toHaveLength(before + 2);
    expect(undoRequests.at(-1)).toEqual({ canvasId: "input-canvas" });
    expect(await page.evaluate(() => (window as any).assistantInputFixture.changedCanvases())).toEqual(["input-canvas", "other-canvas", "input-canvas", "other-canvas"]);
    await page.screenshot({ path: "/tmp/beeftv-assistant-cross-canvas-undo.png" });
    await page.close();
}, 15000);

for (const mode of ["markdown", "zip"] as const) {
    test(`assistant installs ${mode} privately and sends the installed version pin`, async () => {
        running = false; installedSkills = [];
        const page = await browser.newPage();
        await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
        await chooseAddAction(page, "技能");
        await page.getByText("还没有已安装的技能。", { exact: true }).waitFor();
        await page.getByRole("button", { name: "上传本地技能文件", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "安装技能" });
        expect(await dialog.getByText("公开状态", { exact: true }).isVisible()).toBe(false);
        expect(await dialog.getByRole("button", { name: "从空白创建单文件技能" }).count()).toBe(0);
        if (mode === "zip") await dialog.getByText("ZIP 技能包", { exact: true }).click();
        await dialog.locator('input[type="file"]').setInputFiles({ name: mode === "zip" ? "coffee.zip" : "SKILL.md", mimeType: mode === "zip" ? "application/zip" : "text/markdown", buffer: Buffer.from("# Coffee review\nCheck the actual video.") });
        await dialog.getByRole("button", { name: "安装技能", exact: true }).click();
        await dialog.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "移除技能 咖啡审片", exact: true }).waitFor();
        await chooseAddAction(page, "技能");
        await page.getByRole("button", { name: "咖啡审片", exact: true }).waitFor();
        await page.keyboard.press("Escape");
        expect(skillInstalls.at(-1)).toEqual({ sourceType: mode, isPrivate: "true", fileName: mode === "zip" ? "coffee.zip" : "SKILL.md" });
        await page.getByRole("textbox", { name: "给助手的消息" }).fill("请审查咖啡短片");
        const sent = page.waitForResponse(response => response.url().endsWith("/assistant/turns"));
        await page.getByRole("button", { name: "发送", exact: true }).click(); await sent;
        expect(chats.at(-1)?.skills).toEqual([{ skillId: "coffee", versionId: "coffee-v2", contentHash: "b".repeat(64) }]);
        await page.close();
    }, 20000);
}

test("status polling does not pile up initial history reads and reloads paused turn even when status recovers mid-flight", async () => {
    running = false;
    cancelled = false;
    turns.length = 0;
    turns.push({
        turnId: "paused-1",
        userText: "继续分镜脚本",
        selectedNodeIds: [],
        reply: "",
        attachments: [],
        skills: [],
        toolCalls: [],
        proposals: [],
        change: null,
        error: "上一轮已中断",
        errorReason: "turn_interrupted",
        cancelled: false,
        createdAt: "2026-10-08",
    });
    pausedTurnReason = "model_unavailable_for_resume";
    statusPayload = { available: false, reason: "host_busy" };
    let releaseInitialHistory!: () => void;
    const initialHistoryGate = new Promise<void>(resolve => { releaseInitialHistory = resolve; });
    holdHistory = () => initialHistoryGate;

    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    try {
        await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));

        // 1. Wait for initial /assistant/history (#1) and at least two transient /assistant/status polls while #1 is held in flight.
        const pollDeadline = Date.now() + 8000;
        while ((statusCalls < 2 || historyCalls < 1) && Date.now() < pollDeadline) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        await new Promise(resolve => setTimeout(resolve, 250));
        expect(statusCalls).toBeGreaterThanOrEqual(2);
        expect(historyCalls).toBe(1);

        // 2. Flip /assistant/status to available WHILE initial /assistant/history (#1) is STILL in flight!
        const statusCallsBeforeAvailable = statusCalls;
        statusPayload = { available: true, model: { channelId: "ch-1", channelName: "Local", id: "restored-model", name: "Restored" } };
        const availableDeadline = Date.now() + 6000;
        while (statusCalls <= statusCallsBeforeAvailable && Date.now() < availableDeadline) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        // Give the browser a moment to apply setStatus({ available: true }) while history #1 is still held:
        // historyLoading lock must keep historyCalls === 1 during flight, NOT drop a concurrent duplicate.
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(historyCalls).toBe(1);

        // 3. Now let history #1 finish with pausedTurnReason="model_unavailable_for_resume", and prepare history #2 with the resumed reply:
        // settling history #1 must immediately detect that status recovered mid-flight and trigger history #2!
        holdHistory = async () => {
            if (historyCalls >= 2) {
                pausedTurnReason = undefined;
                turns.splice(0, turns.length, {
                    turnId: "paused-1",
                    userText: "继续分镜脚本",
                    selectedNodeIds: [],
                    reply: "模型恢复后已完成续跑。",
                    attachments: [],
                    skills: [],
                    toolCalls: [],
                    proposals: [],
                    change: null,
                    error: null,
                    cancelled: false,
                    createdAt: "2026-10-08",
                });
            }
        };
        releaseInitialHistory();
        await page.getByText("模型恢复后已完成续跑。", { exact: true }).waitFor({ timeout: 6000 });
        expect(historyCalls).toBe(2);
    } finally {
        releaseInitialHistory();
        await page.close();
    }
}, 20000);

test("cold-start 503 hides false failure banner until ready and deleting non-current session never wedges polling", async () => {
    running = false;
    cancelled = false;
    turns.length = 0;
    failHistoryStatus = 503;
    sessionSummaries = [
        { sessionId: "s1", title: "当前主对话", updatedAt: "2026-10-08", turnCount: 1 },
        { sessionId: "s2", title: "旧支线对话", updatedAt: "2026-10-07", turnCount: 1 },
    ];
    statusPayload = { available: false, reason: "host_starting" };

    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));

    // Wait for the host_starting response. The generic loading label may have
    // disappeared before the first browser assertion runs.
    const starting = page.getByText("正在启动助手，稍候读取对话…", { exact: true });
    await starting.waitFor({ timeout: 5000 });
    const pollDeadline = Date.now() + 6000;
    while (statusCalls < 2 && Date.now() < pollDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    expect(await starting.isVisible()).toBe(true);
    expect(await page.getByText("没能读取对话。请重新读取。").count()).toBe(0);
    expect(historyCalls).toBe(0);

    // Once status becomes model_not_configured (read-only host ready), history loads (#1) with s1+s2 and paused turn!
    failHistoryStatus = 0;
    pausedTurnReason = "model_unavailable_for_resume";
    turns.push({
        turnId: "busy",
        userText: "首次读取失败后的对话",
        selectedNodeIds: [],
        reply: "",
        attachments: [],
        skills: [],
        toolCalls: [],
        proposals: [],
        change: null,
        error: "上一轮已中断",
        errorReason: "turn_interrupted",
        cancelled: false,
        createdAt: "2026-10-08",
    });
    statusPayload = { available: false, reason: "model_not_configured" };
    await page.getByText("首次读取失败后的对话", { exact: true }).waitFor({ timeout: 6000 });
    expect(historyCalls).toBe(1);

    // Open session dropdown (s1 + s2 loaded), trigger paused-turn reload (#2) via status becoming available,
    // delete non-current session s2 WHILE #2 is held in flight, let #2 return an active turn (2s poll),
    // and verify 2s background poll #3 still fires (proving historyInFlight returned to 0)!
    await page.getByRole("button", { name: "Agent 更多操作", exact: true }).click();
    await page.getByRole("button", { name: "删除会话 旧支线对话", exact: true }).waitFor({ timeout: 4000 });
    let releaseSecondRead!: () => void;
    const secondReadGate = new Promise<void>(resolve => { releaseSecondRead = resolve; });
    let markSecondReadEntered!: () => void;
    const secondReadEntered = new Promise<void>(resolve => { markSecondReadEntered = resolve; });
    holdHistory = async () => {
        if (historyCalls === 2) {
            markSecondReadEntered();
            await secondReadGate;
            pausedTurnReason = undefined;
            running = true;
            turns.length = 0;
        } else if (historyCalls >= 3) {
            running = false;
            turns.splice(0, turns.length, {
                turnId: "busy",
                userText: "首次读取失败后的对话",
                selectedNodeIds: [],
                reply: "删除支线会话后自动刷新仍然正常。",
                attachments: [],
                skills: [],
                toolCalls: [],
                proposals: [],
                change: null,
                error: null,
                cancelled: false,
                createdAt: "2026-10-08",
            });
        }
    };
    statusPayload = { available: true, model: { channelId: "ch-1", channelName: "Local", id: "restored-model", name: "Restored" } };
    await secondReadEntered;
    await page.getByRole("button", { name: "删除会话 旧支线对话", exact: true }).click();
    await new Promise(resolve => setTimeout(resolve, 150));
    releaseSecondRead();

    await page.getByText("删除支线会话后自动刷新仍然正常。", { exact: true }).waitFor({ timeout: 8000 });
    expect(historyCalls).toBe(3);
    expect(await page.getByRole("button", { name: "删除会话 旧支线对话", exact: true }).count()).toBe(0);
    await page.close();
}, 35000);

test("real Sidebar attaches arbitrary document files without polluting asset library and sends resource references", async () => {
    running = false;
    cancelled = false;
    turns.length = 0;
    const beforeChats = chats.length;
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.evaluate(() => new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase("beeftv-assistant-input");
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
    }));
    await page.reload();
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('button[aria-label="添加素材或技能"]')?.disabled === false);
    const beforeMediaRequests = mediaRequests.length;
    const mdBytes = Buffer.from("# 广告分镜脚本\n\n第 1 镜：清晨咖啡店窗边特写。\n", "utf-8");
    const docxBytes = Buffer.from("PK\x03\x04fake-docx-payload-for-upload-test", "binary");
    const xlsxBytes = Buffer.from("PK\x03\x04fake-xlsx-payload-for-long-name-overflow-check", "binary");
    await composerFiles(page).setInputFiles([
        { name: "script-outline.md", mimeType: "text/markdown", buffer: mdBytes },
        { name: "brand-brief.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: docxBytes },
        { name: "2026-Q4-advertising-creative-breakdown-table-very-long-name.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: xlsxBytes },
    ]);
    await page.getByRole("combobox", { name: "script-outline.md 的用途" }).waitFor();
    await page.getByRole("combobox", { name: "brand-brief.docx 的用途" }).waitFor();
    await page.getByRole("combobox", { name: "2026-Q4-advertising-creative-breakdown-table-very-long-name.xlsx 的用途" }).waitFor();
    expect(registeredAssets).toHaveLength(0);
    expect(await page.evaluate(() => (window as any).assistantInputFixture.assets())).toEqual([]);
    expect(mediaRequests.length).toBe(beforeMediaRequests);
    expect(await page.locator(".canvas-assistant-file-card").count()).toBe(3);
    expect((await page.locator(".canvas-assistant-file-ext").allInnerTexts()).sort()).toEqual(["DOCX", "MD", "XLSX"]);
    expect(await page.getByRole("spinbutton").count()).toBe(0);
    await page.getByRole("combobox", { name: "script-outline.md 的用途" }).click();
    await page.locator(".ant-select-dropdown:visible .ant-select-item-option-content").getByText("参考资料", { exact: true }).waitFor();
    const filePurposes = await (await page.waitForFunction(() => {
        const labels = [...document.querySelectorAll(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content")].map(item => item.textContent);
        return labels.length === 2 ? labels : null;
    })).jsonValue();
    expect(filePurposes).toEqual(["仅分析", "参考资料"]);
    await page.locator(".ant-select-dropdown:visible .ant-select-item-option-content").getByText("参考资料", { exact: true }).click();
    await page.waitForFunction(async () => (await (window as any).assistantInputFixture.draft())?.attachments.some((item: any) => item.name === "script-outline.md" && item.purpose === "reference"));
    await page.reload();
    await page.getByRole("combobox", { name: "script-outline.md 的用途" }).waitFor();
    expect(await page.locator(".canvas-assistant-file-card").count()).toBe(3);
    await page.locator(".canvas-assistant-sidebar").evaluate(async sidebar => {
        await Promise.all(sidebar.getAnimations().map(animation => animation.finished));
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("textbox", { name: "给助手的消息" }).fill("按这些文档拆解镜头");
    const sent = page.waitForResponse(response => response.url().endsWith("/assistant/turns"));
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await sent;
    await page.getByText("已读取提供的参考素材。", { exact: true }).last().waitFor();
    const chat = chats[beforeChats];
    expect(chat?.attachments).toHaveLength(3);
    expect(chat?.attachments.every((item: any) => item.kind === "file" && !item.assetId && Boolean(item.resourceId))).toBe(true);
    expect(chat?.attachments.find((item: any) => item.name === "script-outline.md")?.purpose).toBe("reference");
    expect(chat?.references).toEqual(chat?.attachments.map((item: any) => ({ kind: "resource", id: item.resourceId })));
    await page.close();
}, 30000);

test("thinking level switcher, context usage pill, manual compaction, and 16-item canvas reference limit work in real Sidebar", async () => {
    running = false;
    cancelled = false;
    turns.length = 0;
    turns.push({
        turnId: "ctx-1",
        userText: "帮我拆解前五镜分镜脚本",
        selectedNodeIds: [],
        reply: "已经整理好前五镜的分镜结构，可以继续细化人物与灯光。",
        attachments: [],
        skills: [],
        toolCalls: [],
        proposals: [],
        change: null,
        error: null,
        cancelled: false,
        createdAt: "2026-10-08",
    });
    const durableId = "durable:11111111-1111-1111-1111-111111111111";
    serverSessionId = durableId;
    serverThinkingLevel = "low";
    serverContextUsage = {
        estimatedTokens: 48200,
        contextWindow: 200000,
        percent: 24,
        totalInput: 52000,
        totalOutput: 3400,
        cacheRead: 36000,
        cacheWrite: 1200,
    };

    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.evaluate(() => new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase("beeftv-assistant-input");
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
    }));
    await page.reload();

    await page.getByText("上下文 24%", { exact: true }).waitFor();
    const model = page.getByRole("button", { name: "模型与思考强度", exact: true });
    const effort = page.getByRole("slider", { name: "思考强度" });
    const openSettings = async () => {
        if ((await model.getAttribute("aria-expanded")) !== "true") await model.click();
        await effort.waitFor();
    };
    const thinkingText = () => effort.getAttribute("aria-valuetext");
    await openSettings();
    expect(await thinkingText()).toBe("轻量");

    // 会话思考档位保存失败后应恢复上一次选择。
    rejectNextSessionConfig = true;
    const failedConfigRes = page.waitForResponse(response => response.url().endsWith("/assistant/session-config"));
    await effort.press("Home");
    await failedConfigRes;
    await page.waitForFunction(() => document.querySelector('input[aria-label="思考强度"]')?.getAttribute("aria-valuetext") === "轻量");

    const configRes = page.waitForResponse(response => response.url().endsWith("/assistant/session-config"));
    await effort.press("End");
    await configRes;
    expect(sessionConfigRequests.at(-1)).toEqual({ canvasId: "input-canvas", sessionId: durableId, thinkingLevel: "high" });
    expect(await thinkingText()).toBe("深度");
    await model.click();

    // 验证统一 3 档执行模式：390px 窄屏展开预算面板无横向溢出 -> 开启自定义 ¥88 -> 切「仅查看分析」必须同步撤销预算包 -> 再切回「生成前询问」
    const execBtn = page.getByRole("button", { name: "执行模式", exact: true });
    await execBtn.click();
    await page.getByRole("button", { name: /预算内自动执行/ }).click();
    const customInput = page.getByRole("spinbutton", { name: "自定义预算金额" });
    await customInput.waitFor();
    const presets = page.getByRole("group", { name: "执行模式" }).getByRole("button", { name: /^¥(?:20|50|100|200)$/ });
    expect(await presets.allTextContents()).toEqual(["¥20", "¥50", "¥100", "¥200"]);
    const presetTops = await presets.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().top));
    expect(new Set(presetTops).size).toBe(1);
    expect(await page.getByRole("group", { name: "执行模式" }).getByRole("checkbox").count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await customInput.fill("88");
    const createMandateRes = page.waitForResponse(response => response.url().endsWith("/assistant/mandates") && response.request().method() === "POST");
    await page.getByRole("button", { name: "启用", exact: true }).click();
    await createMandateRes;
    expect(mandateRequests.at(-1)?.body).toMatchObject({ maxAmountCny: 88, maxUnquotedCount: 0 });
    await execBtn.filter({ hasText: "自动 · 余 ¥88" }).waitFor();
    expect(await execBtn.innerText()).toContain("自动 · 余 ¥88");
    expect(await execBtn.getAttribute("data-active")).toBe("true");
    await execBtn.click();
    const revokeRes = page.waitForResponse(response => response.url().includes("/assistant/mandates/") && response.url().endsWith("/revoke"));
    await page.getByRole("button", { name: /仅查看分析/ }).click();
    await revokeRes;
    await execBtn.filter({ hasText: "仅查看" }).waitFor();
    expect(await execBtn.innerText()).toContain("仅查看");
    expect(await execBtn.getAttribute("data-active")).toBeNull();
    await execBtn.click();
    await page.getByRole("button", { name: /生成前询问/ }).click();
    await execBtn.filter({ hasText: "生成前询问" }).waitFor();
    expect(await execBtn.innerText()).toContain("生成前询问");
    expect(await execBtn.getAttribute("data-active")).toBeNull();

    // 悬停上下文占用显示上下文估算与缓存复用量（使用用户语，不暴露英文 token 术语）
    await page.getByText("上下文 24%", { exact: true }).hover();
    await page.getByRole("tooltip").getByText(/48k \/ 200k.*缓存 36k/).waitFor();

    // 等入场动画稳定后检查无横向溢出
    await page.waitForFunction(() => {
        const sidebars = [...document.querySelectorAll(".canvas-assistant-sidebar")];
        return sidebars.length > 0 && sidebars.every(el => el.getAnimations().every(animation => animation.playState !== "running"));
    }, { timeout: 5000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 触发手动压缩上下文 -> 调用 /api/assistant/compact 并更新占用与提示
    const compactRes = page.waitForResponse(response => response.url().endsWith("/assistant/compact"));
    await page.getByRole("button", { name: "压缩上下文", exact: true }).click();
    await compactRes;
    expect(compactRequests.at(-1)).toEqual({ canvasId: "input-canvas", sessionId: durableId });
    await page.getByText("上下文 8%", { exact: true }).waitFor();
    await page.getByText("已压缩较早对话上下文，后续对话会保留关键信息。", { exact: true }).waitFor();

    // 画布参考素材上限统一为 16（超过旧上限 8 仍可添加到 16，第 17 个报新上限提示）
    for (let i = 0; i < 16; i++) {
        await chooseAddAction(page, "引用画布素材");
        await page.getByRole("button", { name: "画布人像", exact: true }).click();
    }
    expect(await page.locator(".canvas-assistant-attachment, .canvas-assistant-media-tile").count()).toBe(16);
    expect(await page.getByText("一次最多添加 8 份参考素材").count()).toBe(0);
    await chooseAddAction(page, "引用画布素材");
    await page.getByRole("button", { name: "画布人像", exact: true }).click();
    await page.getByText("一次最多添加 16 个文件或素材", { exact: true }).waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 刷新后思考深度保持深度思考；非 Durable 旧会话不展示压缩按钮
    await page.reload();
    await page.getByText("上下文 8%", { exact: true }).waitFor();
    await openSettings();
    expect(await thinkingText()).toBe("深度");
    serverSessionId = "legacy-jsonl-1";
    serverThinkingLevel = undefined;
    serverContextUsage = null;
    await page.reload();
    await page.getByText("已经整理好前五镜的分镜结构，可以继续细化人物与灯光。", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "压缩上下文", exact: true }).count()).toBe(0);
    await page.close();
}, 45000);

test("slash / skill picker mounts skill with Enter without submitting and composer accepts dropped canvas nodes", async () => {
    running = false;
    cancelled = false;
    turns.length = 0;
    installedSkills = [
        { skillId: "storyboard", versionId: "v1", contentHash: "a".repeat(64), skillName: "分镜检查", version: "1.0", status: 1, isAdded: true, sourceType: "builtin", description: "检查镜头连贯性" },
        { skillId: "drama", versionId: "v2", contentHash: "b".repeat(64), skillName: "微短剧预检", version: "1.0", status: 1, isAdded: true, sourceType: "builtin", description: "成片合规与精品体检" },
    ];
    const page = await browser.newPage({ viewport: { width: 420, height: 840 } });
    await page.goto(server.url.toString().replace("localhost", "127.0.0.1"));
    await page.evaluate(() => new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase("beeftv-assistant-input");
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
    }));
    await page.reload();

    const chatsBefore = chats.length;
    const textbox = page.getByRole("textbox", { name: "给助手的消息" });
    await textbox.click();
    await page.keyboard.type("/");
    const menu = page.getByRole("listbox", { name: "快捷选择技能" });
    await menu.waitFor({ timeout: 5000 });
    // 点击浮层外应自动关闭，避免浮层残留并阻塞键盘
    await page.locator(".canvas-assistant-log").click({ position: { x: 24, y: 24 } });
    await menu.waitFor({ state: "hidden" });

    // 重新输入 /预检，回车挂载技能而不误发消息
    await textbox.click();
    await page.keyboard.press("Backspace");
    await page.keyboard.type("/预检");
    await menu.waitFor({ timeout: 5000 });
    await menu.getByRole("option", { name: /微短剧预检/ }).waitFor();
    await page.keyboard.press("Enter");
    await menu.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "移除技能 微短剧预检", exact: true }).waitFor();
    expect(chats.length).toBe(chatsBefore);

    // 模拟从左侧大纲拖拽节点落入助手输入区，并确认紧接着再用 / 选第二个技能仍正常
    await page.evaluate(() => {
        const zone = document.querySelector<HTMLElement>('[data-assistant-node-dropzone="true"]');
        if (!zone) throw new Error("missing assistant dropzone");
        const dt = new DataTransfer();
        dt.setData("application/x-beeftv-canvas-node", JSON.stringify({ nodeIds: ["n1"] }));
        zone.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await page.waitForFunction(() => {
        const el = document.querySelector<HTMLElement>('[role="textbox"]');
        return Boolean(el?.textContent?.includes("画布人像") || el?.innerHTML?.includes("node:n1"));
    }, undefined, { timeout: 5000 });
    await page.keyboard.type("/分镜");
    await menu.waitFor({ timeout: 5000 });
    await page.keyboard.press("Enter");
    await menu.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "移除技能 分镜检查", exact: true }).waitFor();

    const sent = page.waitForResponse(response => response.url().endsWith("/assistant/turns"));
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await sent;
    expect(chats.at(-1)?.message).toContain("@[node:n1]");
    expect(chats.at(-1)?.skills).toEqual([
        { skillId: "drama", versionId: "v2", contentHash: "b".repeat(64) },
        { skillId: "storyboard", versionId: "v1", contentHash: "a".repeat(64) },
    ]);
    await page.close();
}, 25000);
