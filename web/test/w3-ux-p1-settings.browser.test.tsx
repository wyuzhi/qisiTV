import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { productCss } from "./fixtures/product-css";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let forceUnavailableUiSession = false;
let releaseInstructionsPut: (() => void) | null = null;
let holdNextInstructionsPut = false;
let notifyInstructionsPutArrived: (() => void) | null = null;

beforeAll(async () => {
    const stubs: Record<string, string> = {
        "@/services/model-config-repository": "export const flushModelConfig=async()=>{}; export const hydrateModelConfig=async()=>({config:{channels:[]},health:'ready'}); export const withoutModelConfigAutosave=(fn)=>fn(); export const getModelConfigPersistenceState=()=>({dirty:false,status:'ready'});",
        "@/services/local-workspace-sync": "export const saveRemoteUserDataNow=async()=>{};",
    };
    const bundle = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/w3-ux-p1-settings-harness.tsx"],
        target: "browser",
        define: {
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
                builder.onResolve({ filter: /^@\// }, (args) =>
                    args.path in stubs
                        ? { path: args.path, namespace: "stub" }
                        : { path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) },
                );
                builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
                    contents: stubs[args.path],
                    loader: "tsx",
                    resolveDir: import.meta.dir,
                }));
            },
        }],
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const js = await bundle.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await productCss();

    let workspaceSettingsRevision = 1;
    let assistantInstructions = "";
    let assistantPrompts: Array<{ name: string; description: string; content: string; updatedAt: string }> = [];
    const buildPersonalizationSnapshot = () => ({
        directory: "/tmp/beeftv-test/assistant",
        agentsFile: "/tmp/beeftv-test/assistant/AGENTS.md",
        promptsDir: "/tmp/beeftv-test/assistant/prompts",
        instructions: assistantInstructions,
        instructionsMaxBytes: 16 * 1024,
        prompts: assistantPrompts,
        maxPrompts: 64,
        promptMaxBytes: 32 * 1024,
    });
    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/harness.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
            if (url.pathname === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            if (url.pathname === "/api/workspace/settings") {
                if (req.method === "PATCH") {
                    workspaceSettingsRevision += 1;
                }
                return Response.json({
                    code: 0,
                    data: {
                        revision: workspaceSettingsRevision,
                        preferences: {
                            theme: "dark",
                            taskCompletionSound: false,
                            taskCompletionSoundPreset: "chime",
                            videoDefaultAudio: "model",
                            autoDownloadEnabled: false,
                            autoDownloadCustomDir: "",
                            canvasMinimap: false,
                            canvasSnapToGrid: false,
                            canvasShowConnections: true,
                            canvasWheelBehavior: "auto",
                            canvasAgentFollow: true,
                            canvasMediaPerformance: "auto",
                        },
                        autoDownload: {
                            enabled: false,
                            directory: "/tmp/BeefTV",
                            defaultDirectory: "/tmp/BeefTV",
                            customDirectory: "",
                            available: true,
                            backendManaged: true,
                        },
                        networkProxy: { mode: "system", effectiveMode: "system", autoConfigOnly: false },
                        canvasDocumentLimitMB: 64,
                        defaultModels: { available: true },
                    },
                });
            }
            if (url.pathname === "/api/assistant/ui-session" && req.method === "POST") {
                if (forceUnavailableUiSession) {
                    return Response.json(
                        { code: 403, data: null, msg: "签发内置 UI 会话需要本地桌面环境", reason: "forbidden" },
                        { status: 403 },
                    );
                }
                return Response.json({
                    code: 0,
                    data: {
                        token: "test-ui-session-token",
                        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                    },
                });
            }
            if (url.pathname === "/api/assistant/personalization" && req.method === "GET") {
                return Response.json({ code: 0, data: buildPersonalizationSnapshot() });
            }
            if (url.pathname === "/api/assistant/personalization/instructions" && req.method === "PUT") {
                const body = (await req.json()) as { instructions?: string };
                if (holdNextInstructionsPut) {
                    holdNextInstructionsPut = false;
                    await new Promise<void>((resolve) => {
                        releaseInstructionsPut = resolve;
                        notifyInstructionsPutArrived?.();
                        notifyInstructionsPutArrived = null;
                    });
                }
                assistantInstructions = String(body.instructions || "");
                return Response.json({ code: 0, data: buildPersonalizationSnapshot() });
            }
            if (url.pathname.startsWith("/api/assistant/personalization/prompts/")) {
                const name = decodeURIComponent(url.pathname.slice("/api/assistant/personalization/prompts/".length));
                if (req.method === "PUT") {
                    const body = (await req.json()) as { description?: string; content?: string };
                    const entry = {
                        name,
                        description: String(body.description || ""),
                        content: String(body.content || ""),
                        updatedAt: new Date().toISOString(),
                    };
                    assistantPrompts = [...assistantPrompts.filter((item) => item.name !== name), entry];
                    return Response.json({ code: 0, data: buildPersonalizationSnapshot() });
                }
                if (req.method === "DELETE") {
                    assistantPrompts = assistantPrompts.filter((item) => item.name !== name);
                    return Response.json({ code: 0, data: buildPersonalizationSnapshot() });
                }
            }
            if (url.pathname === "/api/resources/storage-usage") {
                return Response.json({ code: 0, data: { usage: { usedBytes: 0, totalBytes: 1024 ** 3 }, canvasDocumentMB: 64 } });
            }
            if (url.pathname.startsWith("/api/")) {
                return Response.json({ code: 0, data: { items: [] } });
            }
            const isDark = url.searchParams.get("dark") === "1";
            return new Response(
                `<!doctype html><html class="${isDark ? "dark" : ""}"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/harness.css"><body class="app-user-overlays app-product-overlays app-spatial-overlays"><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
                { headers: { "Content-Type": "text/html" } },
            );
        },
    });

    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => Boolean(p && existsSync(p)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);

afterAll(async () => {
    await browser?.close();
    server?.stop(true);
}, 30000);

test("CanvasPresetPicker supports explicit naming on save, inline rename, delete, and keeps action buttons inside popover bounds for long names", async () => {
    const context = await browser.newContext({ viewport: { width: 960, height: 760 } });
    const page = await context.newPage();
    try {
        await page.goto(`${server.url}?view=preset`);
        await page.getByRole("button", { name: "打开提示词预设" }).click();
        const menu = page.locator(".canvas-preset-picker-menu");
        await menu.waitFor();

        // Clicking save opens inline name input pre-filled from first 16 chars of prompt rather than saving immediately
        await menu.getByRole("button", { name: "保存当前提示词为预设" }).click();
        const nameInput = menu.getByRole("textbox", { name: "预设名称" });
        await nameInput.waitFor();
        expect(await nameInput.inputValue()).toBe("柔和侧逆光，35mm电影镜头，雨");

        const ultraLongName = "超长自定义预设名称测试_ABCDEFGHIJKLMNOPQRSTUVWXYZ_连续无空格夜景电影光影构图预设名称一二三四";
        await nameInput.fill(ultraLongName);
        await nameInput.press("Enter");

        const savedName = ultraLongName.slice(0, 40);
        const renameBtn = menu.getByRole("button", { name: `重命名预设 ${savedName}` });
        const deleteBtn = menu.getByRole("button", { name: `删除预设 ${savedName}` });
        await renameBtn.waitFor();
        await deleteBtn.waitFor();

        // Verify neither Pencil nor Trash2 overflows outside the popover menu horizontally
        const geometry = await menu.evaluate((menuEl) => {
            const menuRect = menuEl.getBoundingClientRect();
            const listEl = menuEl.querySelector(".thin-scrollbar") as HTMLElement;
            const buttons = Array.from(menuEl.querySelectorAll('button[aria-label^="重命名预设"], button[aria-label^="删除预设"]'));
            return {
                listOverflowX: listEl.scrollWidth > listEl.clientWidth + 1,
                buttonsInside: buttons.every((btn) => {
                    const rect = btn.getBoundingClientRect();
                    return rect.width >= 20 && rect.left >= menuRect.left && rect.right <= menuRect.right + 1;
                }),
            };
        });
        expect(geometry).toEqual({ listOverflowX: false, buttonsInside: true });

        // Inline rename via Pencil button
        await renameBtn.click();
        const editInput = menu.getByRole("textbox", { name: `编辑预设名称 ${savedName}` });
        await editInput.waitFor();
        await editInput.fill("雨夜霓虹人物近景");
        await menu.getByRole("button", { name: "保存", exact: true }).click();

        const renamedDeleteBtn = menu.getByRole("button", { name: "删除预设 雨夜霓虹人物近景" });
        await renamedDeleteBtn.waitFor();

        // Delete custom preset
        await renamedDeleteBtn.click();
        expect(await renamedDeleteBtn.count()).toBe(0);
    } finally {
        await context.close();
    }
}, 30000);

test("PromptPreferencesPane focuses on assistant AGENTS.md and slash prompt templates without legacy reverse-prompt or platform-template editors", async () => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 860 } });
    const page = await context.newPage();
    try {
        await page.goto(`${server.url}?view=prompts`);
        const instructionsTextarea = page.getByRole("textbox", { name: "创作助手个性化说明" });
        await instructionsTextarea.waitFor();

        // Legacy reverse-prompt and platform template sections are no longer rendered
        expect(await page.getByText("默认反推指令").count()).toBe(0);
        expect(await page.getByRole("textbox", { name: "图片反推指令" }).count()).toBe(0);
        expect(await page.getByRole("textbox", { name: "视频反推指令" }).count()).toBe(0);
        expect(await page.getByText("提示词模板", { exact: true }).count()).toBe(0);

        const saveBtn = page.getByRole("button", { name: "保存说明" });
        expect(await saveBtn.isDisabled()).toBe(true);

        await instructionsTextarea.fill("- 默认优先使用 16:9 宽银幕构图");
        expect(await saveBtn.isDisabled()).toBe(false);
        await saveBtn.click();
        await page.getByText("已启用", { exact: true }).waitFor();
        expect(await saveBtn.isDisabled()).toBe(true);

        // Create a custom slash prompt template
        await page.getByRole("button", { name: "新建指令" }).click();
        await page.locator("#assistant-prompt-name").fill("shot-polish");
        await page.locator("#assistant-prompt-desc").fill("润色分镜镜头描述");
        await page.locator("#assistant-prompt-content").fill("请润色以下分镜：$ARGUMENTS");
        await page.getByRole("button", { name: "保存指令" }).click();
        await page.getByText("/shot-polish", { exact: true }).waitFor();

        // Reload confirms persistence from backend API
        await page.reload();
        await instructionsTextarea.waitFor();
        expect(await instructionsTextarea.inputValue()).toBe("- 默认优先使用 16:9 宽银幕构图");
        await page.getByText("/shot-polish", { exact: true }).waitFor();

        // Delete the custom slash prompt template
        await page.getByRole("button", { name: "删除 /shot-polish" }).click();
        await page.locator(".ant-modal-confirm").getByRole("button", { name: /^删\s*除$/ }).click();
        await page.getByText("还没有快捷指令").waitFor();
        expect(await page.getByRole("button", { name: "删除 /shot-polish" }).count()).toBe(0);
    } finally {
        await context.close();
    }
}, 30000);

test("PromptPreferencesPane renders explicit empty state when assistant personalization is unavailable", async () => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 860 } });
    const page = await context.newPage();
    forceUnavailableUiSession = true;
    try {
        await page.goto(`${server.url}?view=prompts`);
        await page.getByText("当前运行环境暂不支持助手个性化配置").waitFor();
        expect(await page.getByRole("textbox", { name: "创作助手个性化说明" }).count()).toBe(0);
    } finally {
        forceUnavailableUiSession = false;
        await context.close();
    }
}, 30000);

test("PromptPreferencesPane releases desktop update save guard even when unmounted mid-save", async () => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 860 } });
    const page = await context.newPage();
    try {
        await page.goto(`${server.url}?view=prompts`);
        const instructionsTextarea = page.getByRole("textbox", { name: "创作助手个性化说明" });
        await instructionsTextarea.waitFor();

        // Dirty unsaved edit blocks desktop update preparation while mounted
        await instructionsTextarea.fill("- 未保存的桌面更新保护测试");
        const dirtyError = await page.evaluate(async () => {
            try {
                await window.__prepareDesktopEditorsForUpdate?.();
                return "";
            } catch (err) {
                return err instanceof Error ? err.message : String(err);
            }
        });
        expect(dirtyError).toContain("请先保存或放弃提示词偏好中的改动");

        // Hold PUT in flight, start save, unmount pane before response resolves
        holdNextInstructionsPut = true;
        const arrived = new Promise<void>((resolve) => {
            notifyInstructionsPutArrived = resolve;
        });
        await page.getByRole("button", { name: "保存说明" }).click();
        await arrived;

        // While request is in flight, unmounting must still report an active save
        await page.getByRole("button", { name: "卸载提示词页" }).click();
        expect(await page.evaluate(() => window.__hasActiveDesktopEditorSaves?.())).toBe(true);

        // Once the in-flight request settles, the unmounted guard must release cleanly
        releaseInstructionsPut?.();
        releaseInstructionsPut = null;
        await page.waitForFunction(() => window.__hasActiveDesktopEditorSaves?.() === false, undefined, { timeout: 5000 });
        expect(await page.evaluate(() => window.__hasActiveDesktopEditorSaves?.())).toBe(false);
    } finally {
        holdNextInstructionsPut = false;
        releaseInstructionsPut?.();
        releaseInstructionsPut = null;
        notifyInstructionsPutArrived = null;
        await context.close();
    }
}, 30000);
