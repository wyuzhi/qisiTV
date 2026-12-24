import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { normalizeWorkspaceStartupFailure } from "@/services/workspace-startup-state";

test("a missing website module is distinguished from a damaged local project without exposing the URL", () => {
    for (const message of [
        "Failed to fetch dynamically imported module: https://cdn.invalid/chunk.js?private=never-display",
        "Importing a module script failed.",
        "error loading dynamically imported module",
        "Unable to preload CSS for /chunk.css",
    ]) {
        const failure = normalizeWorkspaceStartupFailure(new TypeError(message));
        expect(failure.reason).toBe("workspace_module_unavailable");
        expect(failure.message).toContain("重新加载网页");
        expect(JSON.stringify(failure)).not.toContain("never-display");
    }
    expect(normalizeWorkspaceStartupFailure(new Error("IndexedDB incomplete")).reason).toBe("workspace_bootstrap_failed");
});

test("a failed entry script leaves a working retry, never reloads on its own and keeps local drafts", async () => {
    const template = await Bun.file(import.meta.dir + "/../index.html").text();
    let opens = 0;
    let available = false;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/") {
            opens++;
            return new Response(template.replaceAll("%BASE_URL%", "/"), { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (path === "/src/main.tsx") {
            return available ? new Response('document.getElementById("root").textContent = localStorage.getItem("draft")', { headers: { "content-type": "text/javascript" } })
                : new Response("offline", { status: 503, headers: { "cache-control": "no-store" } });
        }
        return new Response("", { headers: { "content-type": path.endsWith(".css") ? "text/css" : "image/jpeg" } });
    } });
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 320, height: 560 } });
        page.setDefaultTimeout(5500);
        const downloads: string[] = [];
        page.on("download", file => downloads.push(file.suggestedFilename()));
        await page.goto(server.url.toString());
        await page.getByRole("heading", { name: "qisiTV 页面未能加载" }).waitFor();
        await page.evaluate(() => localStorage.setItem("draft", "原来的草稿"));
        expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
        expect(opens).toBe(1);
        available = true;
        await page.getByRole("button", { name: "重新加载" }).click();
        await page.getByText("原来的草稿", { exact: true }).waitFor();
        expect(opens).toBe(2);
        expect(await page.locator("#boot-help").count()).toBe(0);
        expect(downloads).toEqual([]);
    } finally { await browser.close(); server.stop(true); }
}, 30_000);
