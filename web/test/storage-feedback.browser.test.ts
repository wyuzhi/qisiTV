import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";
import { compileAppStyles } from "./helpers/app-styles";
for (const width of [1440, 390]) for (const dark of [false, true]) test(`reference transport and storage check ${width} dark=${dark}`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
        await page.goto(server.url + "?transport&auto" + (dark ? "&dark" : ""));
        await page.getByRole("combobox", { name: "图片传输方式" }).click();
        await page.getByText("直接传素材", { exact: true }).click();
        await page.getByRole("combobox", { name: "视频传输方式" }).click();
        await page.locator(".ant-select-dropdown:visible").getByText("手动填写 HTTPS 链接", { exact: true }).click();
        await page.getByRole("button", { name: "配置参考素材对象存储" }).click();
        await page.getByRole("button", { name: "保存并测试上传" }).click();
        await page.getByText("存储测试通过", { exact: true }).waitFor();
        await page.getByText("上传、公开读取和测试文件清理均已通过", { exact: true }).waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
        await page.screenshot({ path: import.meta.dir + `/../../output/reference-transport-${width}-${dark}.png`, fullPage: true });
        await page.getByRole("textbox", { name: "S3 端点" }).fill("https://changed.example.com");
        expect(await page.getByText("存储测试通过", { exact: true }).count()).toBe(0);
        expect(errors).toEqual([]);
    } finally { await page.close(); }
}, 30000);

test("failed storage check keeps an actionable HTTP status", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url + "?transport&auto&test-error");
        await page.getByRole("button", { name: "配置参考素材对象存储" }).click();
        await page.getByRole("button", { name: "保存并测试上传" }).click();
        await page.getByText("存储测试未通过", { exact: true }).waitFor();
        await page.getByText(/HTTP 403/).waitFor();
        expect(await page.getByText("存储测试通过", { exact: true }).count()).toBe(0);
    } finally { await page.close(); }
}, 30000);

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
for (const width of [1440, 390]) for (const dark of [false, true]) test(`storage password matches ordinary field height ${width} dark=${dark}`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
        await page.goto(server.url + (dark ? "?dark" : ""));
        await page.getByText("高级选项 · 单画布容量与对象存储").click();
        await page.getByRole("button", { name: "配置参考素材对象存储" }).click();
        const secret = page.locator('input[aria-label="Secret Access Key"]');
        await secret.waitFor({ state: "visible" });
        const geometry = () => secret.evaluate(input => {
            const wrapper = input.closest(".ant-input-affix-wrapper")!;
            const ordinary = document.querySelector('input[aria-label="存储桶公网地址"]')!;
            return {
                password: wrapper.getBoundingClientRect().height,
                ordinary: ordinary.getBoundingClientRect().height,
                innerBackground: getComputedStyle(input).backgroundColor,
            };
        });
        let bounds = await geometry();
        expect(bounds.ordinary).toBe(38);
        expect(bounds.password).toBe(bounds.ordinary);
        expect(bounds.innerBackground).toBe("rgba(0, 0, 0, 0)");
        await secret.fill("fixture-secret");
        await secret.focus();
        bounds = await geometry();
        expect(bounds.password).toBe(bounds.ordinary);
        // CI 的无头浏览器里眼睛图标可能量不出尺寸；这里只验证切换明文后的高度，直接触发点击。
        await page.locator(".ant-input-password-icon").dispatchEvent("click");
        expect(await secret.getAttribute("type")).toBe("text");
        bounds = await geometry();
        expect(bounds.password).toBe(bounds.ordinary);
        expect(bounds.innerBackground).toBe("rgba(0, 0, 0, 0)");
    } finally {
        await page.close();
    }
}, 30000);
beforeAll(async () => {
    const stubs: Record<string, string> = {
        "@/services/model-config-repository": "export const flushModelConfig=async()=>{}; export const hydrateModelConfig=async()=>({config:{channels:[]},health:'ready'}); export const withoutModelConfigAutosave=(fn)=>fn(); export const getModelConfigPersistenceState=()=>({dirty:false,status:'ready'});",
        "@/services/local-workspace-sync": "export const saveRemoteUserDataNow=async()=>{};",
        "@/lib/canvas/canvas-project-generation": "export const isAudioFile=(file)=>file.type.startsWith('audio/');",
    };
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/storage-feedback-harness.tsx"],
        target: "browser",
        define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
        plugins: [
            {
                name: "aliases",
                setup(builder) {
                    builder.onResolve({ filter: /^@\// }, (args) => (args.path in stubs ? { path: args.path, namespace: "stub" } : { path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
                    builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "tsx", resolveDir: import.meta.dir }));
                },
            },
        ],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = await build.outputs.find(output => output.path.endsWith(".js"))!.text();
    const css = await compileAppStyles(await Promise.all(build.outputs.filter(output => output.path.endsWith(".css")).map(output => output.text())));
    let fixtureCanvasDocumentMB = 64;
    let rejectNextCanvasLimitPatch = false;
    server = Bun.serve({
        port: 0,
        fetch: async (req) => {
            const url = new URL(req.url);
            const path = url.pathname;
            if (path === "/app.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
            if (path === "/style.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            if (path === "/api/resources/storage-usage") {
                if (req.method === "GET") {
                    return Response.json({ code: 0, msg: "ok", data: { usage: { usedBytes: 0, totalBytes: 1024 ** 3 }, canvasDocumentMB: fixtureCanvasDocumentMB } });
                }
                if (req.method === "PATCH") {
                    if (rejectNextCanvasLimitPatch) {
                        rejectNextCanvasLimitPatch = false;
                        return Response.json({ code: 500, msg: "容量配置写入失败" }, { status: 500 });
                    }
                    const body = (await req.json()) as { canvasDocumentMB?: number };
                    fixtureCanvasDocumentMB = Number(body.canvasDocumentMB ?? 64);
                    return Response.json({ code: 0, msg: "ok", data: { canvasDocumentMB: fixtureCanvasDocumentMB } });
                }
            }
            if (url.searchParams.has("reject-canvas-limit")) {
                rejectNextCanvasLimitPatch = true;
                fixtureCanvasDocumentMB = 64;
            }
            return new Response('<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/app.js"></script>', {
                headers: { "Content-Type": "text/html" },
            });
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path): path is string => Boolean(path && existsSync(path)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);
afterAll(async () => {
    await browser?.close();
    server?.stop(true);
}, 30000);
test("migration restart advice stays visible while technical details are collapsed", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url + "?migration-error");
        await page.getByRole("button", { name: "更改目录" }).click();
        await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
        await page.getByRole("button", { name: "迁移旧数据并使用新目录" }).click();
        await page.getByText("迁移未完成，原数据已保留，但工作区未能重新打开。请重启 BeefTV", { exact: true }).waitFor();
        expect(await page.getByText(/fixture failure/).isVisible()).toBe(false);
        await page.getByText("错误详情", { exact: true }).click();
        expect(await page.getByText(/fixture failure/).isVisible()).toBe(true);
    } finally {
        await page.close();
    }
}, 30000);
test("failed cleanup closes stale confirmation and retains honest retry state", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url + "?cleanup-error");
        expect(await page.getByText(/原目录可能已部分清理/).count()).toBe(0);
        await page.screenshot({ path: import.meta.dir + "/../../output/storage-before-cleanup.png" });
        await page.getByRole("button", { name: "清理原目录，释放磁盘空间" }).click();
        await page.getByRole("button", { name: "确认并清理", exact: true }).click();
        await page.getByRole("dialog").waitFor({ state: "detached" });
        await page.getByText("临时文件仍在使用中，请重启 BeefTV 后再次清理。当前存储目录不受影响", { exact: true }).waitFor();
        expect(await page.getByText(/原数据仍保留在/).count()).toBe(0);
        await page.getByText(/请保留当前存储目录/).waitFor();
        await page.screenshot({ path: import.meta.dir + "/../../output/storage-cleanup-interrupted.png" });
        await page.getByRole("button", { name: "清理原目录，释放磁盘空间" }).click();
        await page.getByText(/可释放约 0.0 GB/).waitFor();
    } finally {
        await page.close();
    }
}, 30000);
for (const width of [1440, 390])
    for (const dark of [false, true])
        test(`storage and URL entry ${width}px dark=${dark}`, async () => {
            const page = await browser.newPage({ viewport: { width, height: 900 } });
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            try {
                await page.goto(server.url + (dark ? "?dark" : ""));
                await page.getByRole("button", { name: "更改目录" }).click();
                await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
                expect(await page.getByRole("textbox", { name: "新存储目录" }).inputValue()).toBe("D:\\BeefTV");
                await page.getByRole("button", { name: "迁移旧数据并使用新目录" }).click();
                await page.getByText("D:\\BeefTV", { exact: true }).waitFor();
                await page.getByRole("button", { name: "清理原目录，释放磁盘空间" }).click();
                await page.getByRole("button", { name: "确认并清理", exact: true }).click();
                await page.getByRole("button", { name: "清理原目录，释放磁盘空间" }).waitFor({ state: "detached" });
                await page.getByRole("button", { name: "添加测试素材" }).click();
                const input = page.getByRole("textbox", { name: "在线素材地址" });
                await input.fill("http://cdn.example.com/image.png");
                expect(await page.getByRole("button", { name: "添加链接", exact: true }).isDisabled()).toBe(true);
                await input.fill("https://cdn.example.com/image.png");
                const bounds = await page.getByRole("dialog").boundingBox();
                expect(bounds!.x).toBeGreaterThanOrEqual(0);
                expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
                await page.screenshot({ path: import.meta.dir + `/../../output/storage-url-${width}-${dark}.png` });
                await page.getByRole("button", { name: "添加链接", exact: true }).click();
                await page.getByText("image:https://cdn.example.com/image.png", { exact: true }).waitFor();
                await page.getByText("高级选项 · 单画布容量与对象存储").click();
                await page.getByRole("button", { name: "配置参考素材对象存储" }).click();
                await page.getByRole("textbox", { name: "S3 端点", exact: true }).fill("https://s3.example.com");
                await page.getByRole("textbox", { name: "Secret Access Key", exact: true }).fill("fixture-secret");
                await page.getByRole("button", { name: "保存对象存储配置" }).click();
                await page.getByPlaceholder("已保存，留空保持").waitFor();
                expect(await page.getByRole("textbox", { name: "Secret Access Key", exact: true }).inputValue()).toBe("");
                expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
                expect(errors).toEqual([]);
            } finally {
                await page.close();
            }
        }, 30000);
test("file import detaches video previews before releasing URLs on remove, cancel and submit", async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 810 } });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
        await page.goto(server.url + "?dark");
        const open = page.getByRole("button", { name: "添加测试素材" });
        const dialog = page.getByRole("dialog");
        const pick = async () => {
            await open.click();
            await dialog.locator('input[type="file"]').first().setInputFiles(["one.mp4", "two.mp4"].map(name => ({
                name, mimeType: "video/mp4", buffer: Buffer.from(name),
            })));
            await dialog.locator("video[src]").nth(1).waitFor();
            // Observe the original elements even after React removes them from the dialog.
            return page.evaluateHandle(() => {
                const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('[role="dialog"] video[src]'));
                const urls = videos.map(video => video.src);
                const reset = new Set<HTMLVideoElement>();
                for (const video of videos) {
                    const load = video.load.bind(video);
                    video.load = () => {
                        if (!video.hasAttribute("src")) reset.add(video);
                        load();
                    };
                }
                const releases: { index: number; detached: boolean }[] = [];
                const revoke = URL.revokeObjectURL;
                URL.revokeObjectURL = (url) => {
                    const index = urls.indexOf(url);
                    if (index !== -1) {
                        releases.push({ index, detached: reset.has(videos[index]) && !videos[index].hasAttribute("src") });
                    }
                    revoke.call(URL, url);
                };
                return { releases, restore: () => { URL.revokeObjectURL = revoke; } };
            });
        };
        for (const confirm of [false, true]) {
            const tracker = await pick();
            await dialog.getByRole("button", { name: "移除 one.mp4" }).click();
            await page.waitForFunction(state => state.releases.length > 0, tracker);
            expect(await tracker.evaluate(state => state.releases)).toEqual([{ index: 0, detached: true }]);
            expect(await dialog.locator("video[src]").count()).toBe(1);
            await dialog.getByRole("button", { name: confirm ? /添加到画布/ : /取\s*消/ }).click();
            await dialog.waitFor({ state: "hidden" });
            await page.waitForFunction(state => state.releases.length >= 2, tracker);
            expect(await tracker.evaluate(state => state.releases)).toEqual([{ index: 0, detached: true }, { index: 1, detached: true }]);
            await tracker.evaluate(state => state.restore());
            await tracker.dispose();
        }
        expect(errors).toEqual([]);
    } finally {
        await page.close();
    }
}, 30000);

test("enabled own storage supplies links and public-read failures allow manual HTTPS retry", async () => {
    for (const reject of [false, true]) {
        const page = await browser.newPage();
        try {
            await page.goto(server.url + "?auto" + (reject ? "&reject" : ""));
            await page.getByRole("button", { name: "生成测试", exact: true }).click();
            if (reject) {
                await page.getByText("对象存储上传未完成", { exact: true }).waitFor();
                expect(await page.getByRole("button", { name: "使用链接并生成" }).isDisabled()).toBe(true);
                await page.getByRole("textbox", { name: "参考图片", exact: true }).fill("https://cdn.example.com/manual-image");
                await page.getByRole("button", { name: "使用链接并生成" }).click();
            }
            await page.getByText(reject ? "https://cdn.example.com/manual-image" : "https://cdn.example.com/owned-image", { exact: true }).waitFor();
            expect(await page.getByRole("dialog").count()).toBe(0);
        } finally {
            await page.close();
        }
    }
}, 30000);
test("custom single-canvas capacity limit can be customized or set to unlimited", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(String(server.url) + "?reject-canvas-limit");
        await page.getByText("高级选项 · 单画布容量与对象存储").click();
        await page.getByRole("button", { name: "编辑单画布容量上限" }).click();
        const input = page.getByRole("textbox", { name: "单画布容量上限（MB）" });
        await input.waitFor({ state: "visible" });
        expect(await input.inputValue()).toBe("64");
        await input.fill("128");
        await page.getByRole("button", { name: "保存容量设置", exact: true }).click();
        await page.getByRole("alert").filter({ hasText: "容量配置写入失败" }).waitFor();
        await page.getByText(/当前生效上限：64 MB/).waitFor();
        await input.fill("256");
        await page.getByRole("button", { name: "保存容量设置", exact: true }).click();
        await page.getByText("256 MB", { exact: true }).waitFor();
        await page.getByRole("button", { name: "编辑单画布容量上限" }).click();
        await page.getByRole("button", { name: "不限制", exact: true }).click();
        await page.getByRole("button", { name: "编辑单画布容量上限" }).click();
        await page.getByText(/当前生效上限：不限制/).waitFor();
        expect(await input.inputValue()).toBe("0");
    } finally {
        await page.close();
    }
}, 30000);
for (const width of [1440, 390])
    for (const dark of [false, true])
        test(`auto-download directory controls and unavailable state ${width}px dark=${dark}`, async () => {
            const page = await browser.newPage({ viewport: { width, height: 900 } });
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            try {
                await page.goto(String(server.url) + (dark ? "?dark" : ""));
                await page.getByText("C:\\Users\\Creator\\Downloads\\BeefTV", { exact: true }).waitFor();
                await page.getByText("默认下载目录 · 按项目名自动建文件夹", { exact: true }).waitFor();
                expect(await page.getByRole("button", { name: "恢复默认自动下载目录", exact: true }).count()).toBe(0);
                await page.getByRole("button", { name: "更改自动下载目录", exact: true }).click();
                await page.getByText("E:\\BeefTVExports", { exact: true }).waitFor();
                await page.getByText("自定义目录 · 按项目名自动建文件夹", { exact: true }).waitFor();
                await page.getByRole("button", { name: "恢复默认自动下载目录", exact: true }).waitFor();
                expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
                await page.screenshot({ path: import.meta.dir + `/../../output/storage-autodownload-${width}-${dark}.png`, fullPage: true });
                await page.getByRole("button", { name: "恢复默认自动下载目录", exact: true }).click();
                await page.getByText("C:\\Users\\Creator\\Downloads\\BeefTV", { exact: true }).waitFor();
                expect(await page.getByRole("button", { name: "恢复默认自动下载目录", exact: true }).count()).toBe(0);
                await page.goto(String(server.url) + "?autodownload-missing" + (dark ? "&dark" : ""));
                await page.getByRole("alert").filter({ hasText: "当前目录不可用，请检查磁盘连接或重新选择" }).waitFor();
                expect(await page.getByRole("button", { name: "打开自动下载目录", exact: true }).isDisabled()).toBe(true);
                expect(errors).toEqual([]);
            } finally {
                await page.close();
            }
        }, 30000);
