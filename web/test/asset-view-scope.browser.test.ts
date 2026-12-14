import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { BunPlugin } from "bun";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";

import { createZip } from "../src/lib/zip";

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let failConfirm = false;
let gateConfirm = false;
let confirmHits = 0;
let videoFixture = false;
let localVideoFixture = false;
let personalPaginationFixture = false;
const personalPagesRequested = new Set<string>();
let pickerPaginationFixture = false;
let historyPaginationFixture = false;
let assetsApiError = false;
const historyPageRequests: Array<{ page: number; pageSize: number; generated: string | null }> = [];
const uploadedResourceKinds: string[] = [];
const putAssets: Array<{ id: string; kind?: string; title?: string }> = [];
let confirmGate: { promise: Promise<void>; resolve: () => void } | undefined;

function resetConfirmGate() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
        resolve = res;
    });
    confirmGate = { promise, resolve };
}

function libraryAsset(title: string) {
    const id = title === "A-PRIVATE-SECRET" ? "asset-secret" : "asset-replacement";
    if (videoFixture) return {
        id, kind: "video", title, coverUrl: "", tags: [], status: "confirmed", category: "material",
        createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z",
        data: { url: localVideoFixture ? "blob:expired-previous-page" : `/api/resources/${id}/file`, storageKey: localVideoFixture ? "video:owner-a:local-fixture" : `resource:${id}`, width: 64, height: 64, bytes: 8, mimeType: "video/mp4" },
    };
    return {
        id,
        kind: "image",
        title,
        coverUrl: "data:image/png;base64,iVBORw0KGgo=",
        tags: [],
        createdAt: "2026-10-02T00:00:00.000Z",
        updatedAt: "2026-10-02T00:00:00.000Z",
        status: "confirmed",
        category: "material",
        data: {
            dataUrl: "data:image/png;base64,iVBORw0KGgo=",
            storageKey: `resource:${id}`,
            width: 64,
            height: 64,
            bytes: 32,
            mimeType: "image/png",
        },
    };
}

function assetsPayload(title: string) {
    return {
        assets: [libraryAsset(title)],
        kindCounts: { [videoFixture ? "video" : "image"]: 1, all: 1 },
        categoryCounts: { material: 1 },
        folderCounts: {},
        favoriteTotal: 0,
        recentTotal: 1,
        projectCounts: {},
        generatedTotal: 0,
        generatedKindCounts: {},
        page: 1,
        pageSize: 40,
        total: 1,
        hasMore: false,
    };
}

function json(data: unknown, status = 200) {
    return Response.json({ code: status === 200 ? 0 : 1, data, msg: status === 200 ? "ok" : "确认失败：网络中断" }, { status: status === 200 ? 200 : 200 });
}

beforeAll(async () => {
    const plugins: BunPlugin[] = [
        {
            name: "test-source-alias",
            setup(builder) {
                builder.onResolve({ filter: /^@\// }, (args) => ({
                    path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir),
                }));
                builder.onLoad({ filter: /\.(css|svg|png|jpe?g|gif|webp|woff2?)$/ }, () => ({
                    contents: "export default ''",
                    loader: "js",
                }));
            },
        },
    ];
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/asset-view-scope-harness.tsx"],
        plugins,
        target: "browser",
        define: {
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"false"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '""',
            "process.env.NODE_ENV": '"production"',
        },
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = await build.outputs[0].text();
    server = Bun.serve({
        port: 0,
        async fetch(request) {
            const url = new URL(request.url);
            const path = url.pathname;
            if (path === "/harness.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
            if (path === "/harness/release-confirm" && request.method === "POST") {
                confirmGate?.resolve();
                return Response.json({ ok: true });
            }
            if (path === "/api/harness/confirm" && request.method === "POST") {
                confirmHits += 1;
                if (gateConfirm && confirmGate) await confirmGate.promise;
                if (failConfirm) return json({}, 1);
                return json({ ok: true });
            }
            if (path === "/api/resources" && request.method === "POST") {
                const form = await request.formData();
                uploadedResourceKinds.push(String(form.get("kind") || ""));
                return json({
                    resource: {
                        id: `res-uploaded-${uploadedResourceKinds.length}`,
                        kind: String(form.get("kind") || "file"),
                        size: 3,
                        mimeType: "model/gltf-binary",
                        publicUrl: `/api/resources/res-uploaded-${uploadedResourceKinds.length}/file`,
                    },
                });
            }
            if (path.startsWith("/api/assets/") && request.method === "PUT") {
                const body = (await request.json()) as { asset?: { id?: string; kind?: string; title?: string } };
                if (body.asset?.id) putAssets.push({ id: body.asset.id, kind: body.asset.kind, title: body.asset.title });
                return json({ asset: body.asset ?? {} });
            }
            if (path === "/api/assets") {
                if (assetsApiError) {
                    return Response.json({ code: 1, msg: "素材库读取失败" }, { status: 500 });
                }
                if (historyPaginationFixture && url.searchParams.get("generated") === "1") {
                    const reqPage = Number(url.searchParams.get("page")) || 1;
                    const reqPageSize = Number(url.searchParams.get("pageSize")) || 40;
                    historyPageRequests.push({ page: reqPage, pageSize: reqPageSize, generated: url.searchParams.get("generated") });
                    const row = reqPage === 1
                        ? { ...libraryAsset("history-p1-1"), id: "history-p1-1", title: "历史第一页镜头", source: "生成任务", metadata: { generationEffectKey: "eff-1" } }
                        : { ...libraryAsset("history-p2-1"), id: "history-p2-1", title: "历史第二页镜头", source: "生成任务", metadata: { generationEffectKey: "eff-2" } };
                    return json({
                        ...assetsPayload("history"),
                        assets: [row],
                        page: reqPage,
                        pageSize: reqPageSize,
                        total: 2,
                        hasMore: reqPage === 1,
                        generatedTotal: 2,
                        generatedKindCounts: { image: 2 },
                    });
                }
                if (pickerPaginationFixture) {
                    const catalog = [
                        ...Array.from({ length: 84 }, (_, index) => ({
                            ...libraryAsset(`char-img-${index + 1}`),
                            id: `char-img-${index + 1}`,
                            title: `角色图片-${index + 1}`,
                            category: "character",
                            folderId: "",
                        })),
                        ...Array.from({ length: 20 }, (_, index) => ({
                            ...libraryAsset(`mat-img-${index + 1}`),
                            id: `mat-img-${index + 1}`,
                            title: `素材图片-${index + 1}`,
                            category: "material",
                            folderId: "folder-ref",
                        })),
                        ...Array.from({ length: 6 }, (_, index) => ({
                            ...libraryAsset(`mat-vid-${index + 1}`),
                            id: `mat-vid-${index + 1}`,
                            kind: "video",
                            title: `参考视频-${index + 1}`,
                            category: "material",
                            folderId: "",
                        })),
                    ];
                    if (!url.searchParams.has("page")) return json({ assets: catalog.map((item) => ({ id: item.id, kind: item.kind, category: item.category, folderId: item.folderId, status: item.status, title: item.title, createdAt: item.createdAt, updatedAt: item.updatedAt })) });
                    const reqKind = url.searchParams.get("kind") || "";
                    const reqCategory = url.searchParams.get("category") || "";
                    const reqFolderId = url.searchParams.get("folderId") || "";
                    const kindScoped = catalog.filter((item) => !reqKind || item.kind === reqKind);
                    const categoryScoped = kindScoped.filter((item) => !reqFolderId || item.folderId === reqFolderId);
                    const categoryCounts: Record<string, number> = {};
                    for (const item of categoryScoped) {
                        categoryCounts[item.category] = (categoryCounts[item.category] || 0) + 1;
                    }
                    const folderScoped = kindScoped.filter((item) => !reqCategory || item.category === reqCategory);
                    const folderCounts: Record<string, number> = {};
                    for (const item of folderScoped) {
                        folderCounts[item.folderId || ""] = (folderCounts[item.folderId || ""] || 0) + 1;
                    }
                    const filtered = categoryScoped.filter((item) => !reqCategory || item.category === reqCategory);
                    const reqPage = Number(url.searchParams.get("page")) || 1;
                    const reqPageSize = Math.min(Number(url.searchParams.get("pageSize")) || 40, 120);
                    const start = (reqPage - 1) * reqPageSize;
                    await Bun.sleep(25);
                    return json({
                        ...assetsPayload("picker-fixture"),
                        assets: filtered.slice(start, start + reqPageSize),
                        page: reqPage,
                        pageSize: reqPageSize,
                        total: filtered.length,
                        hasMore: start + reqPageSize < filtered.length,
                        kindCounts: { image: 104, video: 6 },
                        categoryCounts,
                        folderCounts,
                    });
                }
                if (personalPaginationFixture) {
                    const history = Array.from({ length: 37 }, (_, index) => ({ ...libraryAsset(`history-${index}`), id: `history-${index}`, source: "生成任务", metadata: { generationEffectKey: `effect-${index}`, projectName: "历史项目" } }));
                    const personal = Array.from({ length: 123 }, (_, index) => ({ ...libraryAsset(`personal-${index + 1}`), id: `personal-${index + 1}`, tags: index === 122 ? ["tag-only-marker"] : [], metadata: index === 122 ? { projectName: "project-only-marker" } : {} }));
                    const catalog = [...history, ...personal];
                    if (!url.searchParams.has("page")) return json({ assets: catalog.map((item) => ({ id: item.id, kind: item.kind, category: item.category, status: item.status, title: item.title, createdAt: item.createdAt, updatedAt: item.updatedAt })) });
                    const personalOnly = url.searchParams.get("personal") === "1";
                    const category = url.searchParams.get("category") || "";
                    const uncategorized = url.searchParams.get("uncategorized") === "1";
                    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
                    if (personalOnly && !category) personalPagesRequested.add([url.searchParams.get("page"), url.searchParams.get("pageSize")].join(":"));
                    const scoped = personalOnly ? personal : catalog;
                    const filtered = scoped.filter((item) => {
                        if (category && item.category !== category) return false;
                        if (uncategorized && "folderId" in item && Boolean(item.folderId)) return false;
                        if (!q) return true;
                        const projectName = typeof (item.metadata as { projectName?: unknown } | undefined)?.projectName === "string"
                            ? (item.metadata as { projectName: string }).projectName
                            : "";
                        return [item.title, item.source, ...(item.tags || []), projectName].join(" ").toLowerCase().includes(q);
                    });
                    const page = Number(url.searchParams.get("page")) || 1;
                    const pageSize = Math.min(Number(url.searchParams.get("pageSize")) || 40, 120);
                    const start = (page - 1) * pageSize;
                    return json({
                        ...assetsPayload("fixture"),
                        assets: filtered.slice(start, start + pageSize),
                        page,
                        pageSize,
                        total: filtered.length,
                        hasMore: start + pageSize < filtered.length,
                        generatedTotal: history.length,
                        kindCounts: { image: scoped.length },
                        folderCounts: { "": scoped.length },
                        projectCounts: personalOnly ? { "project-only-marker": 1, "未关联项目": 122 } : { "历史项目": 37, "project-only-marker": 1, "未关联项目": 122 },
                    });
                }
                if (url.searchParams.get("status") === "archived") {
                    return json({ ...assetsPayload("REPLACEMENT-VISIBLE"), assets: [], total: 0, kindCounts: {}, categoryCounts: {} });
                }
                return json(assetsPayload("A-PRIVATE-SECRET"));
            }
            if (path === "/api/asset-folders") {
                return json({
                    folders: pickerPaginationFixture
                        ? [{ id: "folder-ref", parentId: "", name: "参考图", position: 0 }]
                        : [],
                });
            }
            if (/^\/api\/resources\/[^/]+(?:\/playback)?$/.test(path)) return json({ resource: {
                id: path.split("/")[3], kind: "video", provider: "local", playbackStatus: "ready",
            } });
            if (/^\/api\/resources\/[^/]+\/file$/.test(path)) return new Response(new Uint8Array(8), { headers: { "Content-Type": "video/mp4" } });
            if (path.startsWith("/api/")) return json([]);
            return new Response('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/harness.js"></script>', { headers: { "Content-Type": "text/html" } });
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((path): path is string => Boolean(path && existsSync(path)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60_000);

beforeEach(async () => {
    await page?.close();
    videoFixture = false;
    localVideoFixture = false;
    personalPaginationFixture = false;
    personalPagesRequested.clear();
    pickerPaginationFixture = false;
    historyPaginationFixture = false;
    assetsApiError = false;
    historyPageRequests.length = 0;
    uploadedResourceKinds.length = 0;
    putAssets.length = 0;
    failConfirm = false;
    gateConfirm = false;
    confirmHits = 0;
    resetConfirmGate();
    page = await browser.newPage();
});

test("personal library filters history on server before paging and avoids raw JSON false matches", async () => {
    await page.goto("about:blank");
    personalPaginationFixture = true;
    await page.goto(`${server.url}?picker=0`);
    await page.getByRole("button", { name: "查看素材：personal-1", exact: true }).waitFor();
    // Check that filtering happens on the server before pagination. A repeated
    // fetch of the same first page does not constitute scanning a later page.
    expect([...personalPagesRequested]).toEqual(["1:40"]);
    expect(await page.getByRole("button", { name: /^查看素材：personal-/ }).count()).toBe(40);
    expect(await page.getByRole("button", { name: /^查看素材：history-/ }).count()).toBe(0);
    expect(await page.getByText("1-40 / 共 123 条", { exact: true }).count()).toBe(1);
    await page.getByRole("button", { name: "2", exact: true }).click();
    await page.getByRole("button", { name: "查看素材：personal-41", exact: true }).waitFor();
    expect(await page.getByRole("button", { name: /^查看素材：personal-/ }).count()).toBe(40);
    expect(await page.getByRole("button", { name: "查看素材：personal-1", exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "4", exact: true }).click();
    await page.getByRole("button", { name: "查看素材：personal-121", exact: true }).waitFor();
    expect(await page.getByRole("button", { name: /^查看素材：personal-/ }).count()).toBe(3);
    expect(await page.getByRole("button", { name: "下一页", exact: true }).isDisabled()).toBe(true);
    await page.getByText("40 条/页", { exact: true }).click();
    await page.getByText("80 条/页", { exact: true }).click();
    await page.getByRole("button", { name: "查看素材：personal-1", exact: true }).waitFor();
    expect(await page.getByRole("button", { name: /^查看素材：personal-/ }).count()).toBe(80);
    await page.getByRole("button", { name: "搜索资产", exact: true }).click();
    await page.getByPlaceholder("搜索资产").fill("personal-12");
    await page.waitForFunction(() => document.querySelectorAll('button[aria-label^="查看素材：personal-"]').length === 5);
    expect(await page.getByRole("button", { name: /^查看素材：personal-/ }).count()).toBe(5);
    await page.getByPlaceholder("搜索资产").fill("tag-only-marker");
    await page.waitForFunction(() => document.querySelectorAll('button[aria-label^="查看素材：personal-"]').length === 1);
    expect(await page.getByRole("button", { name: "查看素材：personal-123", exact: true }).count()).toBe(1);
    await page.getByPlaceholder("搜索资产").fill("project-only-marker");
    await page.waitForFunction(() => document.querySelectorAll('button[aria-label="查看素材：personal-123"]').length === 1);
    expect(await page.getByRole("button", { name: "查看素材：personal-123", exact: true }).count()).toBe(1);
    await page.getByPlaceholder("搜索资产").fill("coverurl");
    await page.waitForFunction(() => document.querySelectorAll('button[aria-label^="查看素材：personal-"]').length === 0);
    expect(await page.getByRole("button", { name: /^查看素材：personal-/ }).count()).toBe(0);
}, 30_000);

test("picker modal switches to page 2 at 80/page, preserves selected category across pageSize change, shows full category counts, and resets scroll", async () => {
    await page.goto("about:blank");
    pickerPaginationFixture = true;
    await page.goto(`${server.url}?picker=1`);
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByText("角色图片-1", { exact: true }).waitFor();

    // Narrow to 图片 (104 items: 84 character + 20 material).
    await dialog.getByRole("button", { name: "图片", exact: true }).click();
    await dialog.getByText("1-40 / 共 104 项", { exact: true }).waitFor();

    // Sidebar category counts reflect the full filtered library rather than the current page length (40).
    const allCategoryBtn = dialog.locator(".asset-picker-categories button", { hasText: "全部素材" });
    const characterCategoryBtn = dialog.locator(".asset-picker-categories button", { hasText: "角色" });
    const materialCategoryBtn = dialog.locator(".asset-picker-categories button", { hasText: "素材" }).last();
    expect(await allCategoryBtn.locator(".assets-filter-count").textContent()).toBe("104");
    expect(await characterCategoryBtn.locator(".assets-filter-count").textContent()).toBe("84");
    expect(await materialCategoryBtn.locator(".assets-filter-count").textContent()).toBe("20");

    // Select 角色 (84 items), then switch 40 -> 80 per page: category must stay selected (not reset to 全部素材).
    await characterCategoryBtn.click();
    await dialog.getByText("1-40 / 共 84 项", { exact: true }).waitFor();
    expect(await characterCategoryBtn.getAttribute("aria-pressed")).toBe("true");

    await dialog.locator(".app-pagination-size").click();
    await page.getByText("80 项/页", { exact: true }).click();
    await dialog.getByText("1-80 / 共 84 项", { exact: true }).waitFor();
    await dialog.getByText("角色图片-80", { exact: true }).waitFor();
    expect(await characterCategoryBtn.getAttribute("aria-pressed")).toBe("true");
    expect(await dialog.locator(".asset-picker-card").count()).toBe(80);
    expect(await allCategoryBtn.locator(".assets-filter-count").textContent()).toBe("104");
    expect(await characterCategoryBtn.locator(".assets-filter-count").textContent()).toBe("84");

    // Pagination bar lives outside the scrollable grid wrap so it remains pinned below the grid.
    const paginationInsideScroll = await dialog.evaluate(() => Boolean(document.querySelector(".asset-picker-grid-wrap .app-pagination-bar")));
    expect(paginationInsideScroll).toBe(false);

    // Scroll down inside grid wrap, then switch to page 2: shows the remaining 4 items and resets scrollTop to 0.
    await dialog.locator(".asset-picker-grid-wrap").evaluate((el) => {
        el.style.maxHeight = "200px";
        el.style.overflowY = "auto";
        el.scrollTop = 320;
    });
    expect(await dialog.locator(".asset-picker-grid-wrap").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await dialog.locator(".app-pagination-pages").getByRole("button", { name: "2", exact: true }).click();
    await dialog.getByText("81-84 / 共 84 项", { exact: true }).waitFor();
    await dialog.getByText("角色图片-84", { exact: true }).waitFor();
    expect(await dialog.locator(".asset-picker-card").count()).toBe(4);
    expect(await dialog.locator(".app-pagination-btn.is-active").textContent()).toBe("2");
    expect(await dialog.locator(".asset-picker-grid-wrap").evaluate((el) => el.scrollTop)).toBe(0);
    // Sidebar category counts remain full-library totals on page 2 as well (not 4).
    expect(await allCategoryBtn.locator(".assets-filter-count").textContent()).toBe("104");
    expect(await characterCategoryBtn.locator(".assets-filter-count").textContent()).toBe("84");
    expect(await materialCategoryBtn.locator(".assets-filter-count").textContent()).toBe("20");
}, 30_000);

test("assets page keeps sibling builtin category and custom folder sidebar counts when selecting either", async () => {
    await page.goto("about:blank");
    pickerPaginationFixture = true;
    await page.goto(`${server.url}?entry=%2Fassets&picker=0`);
    await page.getByRole("button", { name: "查看素材：角色图片-1", exact: true }).waitFor();

    const sidebar = page.locator("aside.assets-collection-filters");
    const allBtn = sidebar.locator("button.assets-filter-item", { hasText: "全部" }).first();
    const charBtn = sidebar.locator("button.assets-filter-item", { hasText: "角色" }).first();
    const refFolderBtn = sidebar.locator("button.assets-filter-item", { hasText: "参考图" }).first();
    await refFolderBtn.waitFor();

    expect(await allBtn.locator(".assets-filter-count").textContent()).toBe("110");
    expect(await charBtn.locator(".assets-filter-count").textContent()).toBe("84");
    expect(await refFolderBtn.locator(".assets-filter-count").textContent()).toBe("20");

    // Clicking custom folder (only material items inside) must NOT zero out sibling 角色 count.
    await refFolderBtn.click();
    await page.getByRole("button", { name: "查看素材：素材图片-1", exact: true }).waitFor();
    expect(await allBtn.locator(".assets-filter-count").textContent()).toBe("110");
    expect(await charBtn.locator(".assets-filter-count").textContent()).toBe("84");
    expect(await refFolderBtn.locator(".assets-filter-count").textContent()).toBe("20");

    // Clicking builtin 角色 category must NOT zero out sibling 全部 or custom folder counts.
    await charBtn.click();
    await page.getByRole("button", { name: "查看素材：角色图片-1", exact: true }).waitFor();
    expect(await allBtn.locator(".assets-filter-count").textContent()).toBe("110");
    expect(await charBtn.locator(".assets-filter-count").textContent()).toBe("84");
    expect(await refFolderBtn.locator(".assets-filter-count").textContent()).toBe("20");
}, 30_000);

test("asset detail resolves owned video for native playback instead of loading the protected resource URL", async () => {
    videoFixture = true;
    await page.goto(server.url.toString());
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "查看素材：A-PRIVATE-SECRET", exact: true }).click({ timeout: 5000 });
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>(".asset-archive-preview video")?.getAttribute("src")?.startsWith("blob:"));
    expect(await page.locator(".asset-archive-preview video").getAttribute("src")).toStartWith("blob:");
}, 15_000);

test("local video detail restores persisted bytes after a page reload", async () => {
    videoFixture = true;
    localVideoFixture = true;
    await page.goto(server.url.toString());
    await page.getByRole("dialog").waitFor();
    await page.evaluate(() => (window as Window & { __assetViewHarness: { seedLocalVideo: () => Promise<string> } }).__assetViewHarness.seedLocalVideo());
    await page.reload();
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "查看素材：A-PRIVATE-SECRET", exact: true }).click({ timeout: 5000 });
    await page.waitForFunction(() => {
        const src = document.querySelector<HTMLVideoElement>(".asset-archive-preview video")?.getAttribute("src");
        return src?.startsWith("blob:") && src !== "blob:expired-previous-page";
    });
    expect(await page.locator(".asset-archive-preview video").evaluate(async (video) => (await fetch((video as HTMLVideoElement).src)).text())).toBe("persisted-local-video");
}, 15_000);

test("history tab loads generated=1 pages via 加载更多 and personal tab recovers from 素材读取失败 error", async () => {
    assetsApiError = true;
    await page.goto(`${server.url}?entry=%2Fassets&picker=0`);
    await page.getByText("素材读取失败", { exact: true }).waitFor();
    assetsApiError = false;
    await page.getByRole("button", { name: /^重\s*试$/ }).click();
    await page.getByRole("button", { name: "查看素材：A-PRIVATE-SECRET", exact: true }).waitFor();

    historyPaginationFixture = true;
    await page.goto(`${server.url}?entry=${encodeURIComponent("/assets?tab=history")}&picker=0`);
    await page.getByRole("button", { name: "查看生成结果：历史第一页镜头" }).waitFor();
    expect(historyPageRequests).toEqual([{ page: 1, pageSize: 40, generated: "1" }]);
    const loadMoreBtn = page.getByRole("button", { name: "加载更多", exact: true });
    await loadMoreBtn.waitFor();
    await loadMoreBtn.click();
    await page.getByRole("button", { name: "查看生成结果：历史第二页镜头" }).waitFor();
    await page.getByText("没有更多了", { exact: true }).waitFor();
    expect(historyPageRequests).toEqual([
        { page: 1, pageSize: 40, generated: "1" },
        { page: 2, pageSize: 40, generated: "1" },
    ]);
}, 20_000);

test("assets page create menu wires 3D model upload and ZIP archive import", async () => {
    await page.goto(`${server.url}?entry=%2Fassets&picker=0`);
    await page.getByRole("button", { name: "查看素材：A-PRIVATE-SECRET", exact: true }).waitFor();
    await page.locator(".collection-header-create").click();
    const [modelChooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByText("上传 3D 模型", { exact: true }).click(),
    ]);
    await modelChooser.setFiles({
        name: "prop.glb",
        mimeType: "model/gltf-binary",
        buffer: Buffer.from("glb"),
    });
    await page.getByText("3D 模型已保存", { exact: true }).waitFor();
    expect(uploadedResourceKinds).toContain("file");
    expect(putAssets.filter((item) => item.kind === "model" && item.title === "prop")).toHaveLength(1);
    expect(await page.locator('[data-testid="assets-model-upload-input"]').inputValue()).toBe("");

    await page.locator(".collection-header-create").click();
    const [secondModelChooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByText("上传 3D 模型", { exact: true }).click(),
    ]);
    await secondModelChooser.setFiles({
        name: "prop.glb",
        mimeType: "model/gltf-binary",
        buffer: Buffer.from("glb"),
    });
    for (let i = 0; i < 100 && putAssets.filter((item) => item.kind === "model" && item.title === "prop").length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(putAssets.filter((item) => item.kind === "model" && item.title === "prop")).toHaveLength(2);
    expect(await page.locator('[data-testid="assets-model-upload-input"]').inputValue()).toBe("");

    const archiveBlob = await createZip([{
        name: "assets.json",
        data: JSON.stringify({
            app: "infinite-canvas",
            version: 1,
            exportedAt: "2026-08-14T00:00:00.000Z",
            assets: [{
                id: "zip-text-1",
                kind: "text",
                title: "ZIP 导入台词",
                coverUrl: "",
                tags: ["script"],
                status: "confirmed",
                source: "manual",
                data: { content: "雨夜开场" },
                createdAt: "2026-08-14T00:00:00.000Z",
                updatedAt: "2026-08-14T00:00:00.000Z",
            }],
            files: [],
        }),
    }]);
    await page.locator(".collection-header-create").click();
    const [archiveChooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByText("导入素材包", { exact: true }).click(),
    ]);
    const archivePayload = {
        name: "assets.zip",
        mimeType: "application/zip",
        buffer: Buffer.from(await archiveBlob.arrayBuffer()),
    };
    await archiveChooser.setFiles(archivePayload);
    await page.getByText("已导入 1 个素材", { exact: true }).waitFor();
    expect(putAssets.filter((item) => item.title === "ZIP 导入台词")).toHaveLength(1);
    expect(await page.locator('[data-testid="assets-archive-import-input"]').inputValue()).toBe("");

    // Re-selecting the exact same archive filename must still fire change and import again.
    await page.locator(".collection-header-create").click();
    const [secondArchiveChooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByText("导入素材包", { exact: true }).click(),
    ]);
    await secondArchiveChooser.setFiles(archivePayload);
    for (let i = 0; i < 100 && putAssets.filter((item) => item.title === "ZIP 导入台词").length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(putAssets.filter((item) => item.title === "ZIP 导入台词")).toHaveLength(2);
    expect(await page.locator('[data-testid="assets-archive-import-input"]').inputValue()).toBe("");
}, 20_000);

test("picker working lock blocks Escape during confirm and resets on external unmount", async () => {
    gateConfirm = true;
    await page.goto(`${server.url}?entry=%2Fassets`);
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByText("A-PRIVATE-SECRET").click();
    await dialog.getByRole("button", { name: /确认选用/ }).click();
    await page.waitForFunction(() => document.querySelectorAll(".ant-modal-wrap").length > 0);
    await page.keyboard.press("Escape");
    expect(await dialog.isVisible()).toBe(true);

    await page.getByRole("button", { name: "force-close-picker", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    confirmGate?.resolve();

    await page.getByRole("button", { name: "open-picker", exact: true }).click();
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
}, 20_000);

afterAll(async () => {
    confirmGate?.resolve();
    server?.stop(true);
    await page?.close({ runBeforeUnload: false });
    await browser?.close();
}, 15_000);
