#!/usr/bin/env node
/** Exercise the actual website bundle against an isolated stdio MCP process.
 * Requires a /qisitv/ build in web/dist, Go, and Chrome. No saved credentials,
 * generation requests, user folders, or existing Agent configuration are used.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "../web/node_modules/playwright/index.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.join(root, "web/dist");
const site = new URL("http://127.0.0.1:5174/qisitv/");
await fs.access(path.join(dist, "index.html"));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "qisitv-mcp-smoke-"));
const executable = path.join(tmp, process.platform === "win32" ? "qisitv-connect.exe" : "qisitv-connect");
const children = [];
let browser;

async function until(fn, label) {
    for (let attempt = 0; attempt < 60; attempt++) {
        const result = await fn();
        if (result) return result;
        await delay(200);
    }
    throw new Error("Timed out waiting for " + label);
}

function start(command, port) {
    const child = spawn(executable, [command, "--port", String(port)], {
        cwd: tmp, stdio: ["pipe", "pipe", "ignore"],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: tmp, USERPROFILE: tmp, QISITV_CONNECT_CONFIG_DIR: tmp },
    });
    children.push(child);
    return child;
}

async function openClient(port) {
    // Keep both subprocesses under the test runner's control. Cold-start and
    // automatic idle shutdown are covered by the connector's Go tests.
    const server = start("serve", port);
    await until(async () => {
        assert.equal(server.exitCode, null, "isolated bridge failed to start");
        return fs.access(path.join(tmp, "connection.json")).then(() => true, () => false);
    }, "bridge configuration");
    const client = start("mcp", port);
    const replies = new Map();
    createInterface({ input: client.stdout }).on("line", line => {
        const reply = JSON.parse(line);
        replies.get(reply.id)?.(reply);
    });
    let id = 0;
    const send = frame => client.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    const rpc = (method, params) => new Promise((resolve, reject) => {
        const key = ++id;
        const timer = setTimeout(() => {
            replies.delete(key);
            reject(new Error("No reply from " + method));
        }, 20_000);
        replies.set(key, reply => {
            clearTimeout(timer);
            replies.delete(key);
            if (reply.error) reject(new Error(method + " failed, code " + reply.error.code));
            else resolve(reply.result);
        });
        send({ id: key, method, params });
    });
    const hello = await rpc("initialize", {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qisitv-smoke", version: "1" },
    });
    assert.equal(hello.serverInfo.name, "qisitv-web");
    send({ method: "notifications/initialized" });
    const names = (await rpc("tools/list", {})).tools.map(tool => tool.name);
    return async (name, args = {}, rejected = false) => {
        assert(names.includes(name));
        assert(name.startsWith("canvas_") || ["qisitv_pair", "asset_import"].includes(name));
        const reply = await rpc("tools/call", { name, arguments: args });
        if (rejected) {
            assert.equal(reply.isError, true, name + " should be rejected");
            return reply.structuredContent.error.code;
        }
        assert(!reply.isError, name + " failed");
        return reply.structuredContent.result;
    };
}

async function openWebsite(port, counts) {
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const context = await browser.newContext({ locale: "zh-CN", acceptDownloads: false, serviceWorkers: "block" });
    await context.grantPermissions(["local-network-access"], { origin: site.origin });
    await context.addInitScript(port => {
        window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("mcp-test", { create: true });
        const remap = value => typeof value === "string"
            ? value.replace(/^(http|ws):\/\/127\.0\.0\.1:17372\//, "$1://127.0.0.1:" + port + "/") : value;
        const fetch = window.fetch.bind(window);
        window.fetch = (url, options) => fetch(remap(url), options);
        window.WebSocket = new Proxy(window.WebSocket, {
            construct: (target, args) => Reflect.construct(target, [remap(args[0]), ...args.slice(1)]),
        });
    }, port);
    // Serve the compiled site through Playwright. No traffic goes to a dev
    // server that may already be listening on the allowed browser origin.
    await context.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === site.origin && url.pathname.startsWith(site.pathname) && request.method() === "GET") {
            const file = path.resolve(dist, decodeURIComponent(url.pathname.slice(site.pathname.length)) || "index.html");
            assert(file.startsWith(dist + path.sep));
            return route.fulfill({ path: file });
        }
        if (url.origin === "http://127.0.0.1:" + port && ["/pair", "/resume", "/unpair"].includes(url.pathname)) {
            if (request.method() === "POST") counts.push(url.pathname);
            return route.continue();
        }
        counts.push("unexpected");
        return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("response", response => {
        const url = new URL(response.url());
        if (url.port === String(port) && !response.ok()) counts.push("HTTP " + response.status());
    });
    page.on("requestfailed", request => {
        if (new URL(request.url()).port === String(port)) counts.push("transport failed");
    });
    page.on("download", () => counts.push("download"));
    page.on("pageerror", () => counts.push("page-error"));
    return page;
}

async function checkCanvas(page, call, sessionId) {
    const current = async () => (await call("canvas_current", { sessionId })).interaction;
    assert.equal(await current(), null);
    const { project } = await call("canvas_create", { sessionId, title: "MCP 回归" });
    const canvasId = project.id;
    await page.waitForURL(url => url.hash.includes("/canvas/" + canvasId));
    await page.getByRole("button", { name: "添加节点", exact: true }).waitFor();
    await until(async () => (await current())?.canvasId === canvasId, "current canvas");
    const get = async () => (await call("canvas_get", { sessionId, canvasId })).project;
    const initial = await get();
    assert.deepEqual(initial.nodes, []);
    let revision = initial.revision;
    const write = async (name, args) => {
        assert.equal((await current()).canvasId, canvasId);
        assert.equal((await get()).revision, revision);
        const result = await call(name, { sessionId, canvasId, baseRevision: revision, ...args });
        assert.equal(result.project.revision, ++revision);
    };
    await write("canvas_add_node", { node: { type: "text", id: "script", metadata: { content: "第一镜" } } });
    const stale = await call("canvas_add_node", { sessionId, canvasId, baseRevision: initial.revision, node: { type: "text" } }, true);
    assert.equal(stale, "revision_conflict");
    await write("asset_import", { kind: "image", nodeId: "cover", path: path.join(dist, "qisitv-logo.jpg") });
    await write("canvas_add_node", { node: { type: "video", id: "clip" } });
    await write("canvas_set_reference", { sourceNodeId: "cover", targetNodeId: "clip", role: "first-frame" });
    await write("canvas_connect_nodes", { connection: { id: "prompt", fromNodeId: "script", toNodeId: "clip" } });
    await page.waitForFunction(() => document.querySelectorAll("[data-node-id]").length === 3);
    await page.locator('[data-node-id="cover"]').first().click({ position: { x: 72, y: 65 } });
    await until(async () => (await current())?.selectedNodeIds?.includes("cover"), "selected reference");
    await page.reload();
    await until(async () => (await call("canvas_list_sessions")).sessions.some(
        item => item.sessionId === sessionId && item.projectId === canvasId,
    ), "resumed canvas");
    await page.waitForFunction(() => document.querySelectorAll("[data-node-id]").length === 3);
    const restored = await get();
    assert.equal(restored.nodes.length, 3);
    assert.equal(restored.nodes.find(n => n.id === "script").metadata.content, "第一镜");
    assert.equal(restored.nodes.find(n => n.id === "clip").metadata.videoStartFrameNodeId, "cover");
    assert.equal(restored.connections.length, 2);
    for (const [i, a] of restored.nodes.entries()) {
        for (const b of restored.nodes.slice(i + 1)) {
            assert(a.position.x + a.width <= b.position.x || b.position.x + b.width <= a.position.x
                || a.position.y + a.height <= b.position.y || b.position.y + b.height <= a.position.y,
                "nodes added without positions should not overlap");
        }
    }
    const frame = restored.connections.find(edge => edge.fromNodeId === "cover");
    await write("canvas_disconnect", { connectionId: frame.id });
    const detached = await get();
    assert.equal(detached.nodes.find(n => n.id === "clip").metadata.videoStartFrameNodeId, undefined);
    assert.deepEqual(detached.connections.map(edge => edge.id), ["prompt"]);
    await page.evaluate(() => {
        const check = FileSystemDirectoryHandle.prototype.queryPermission;
        FileSystemDirectoryHandle.prototype.queryPermission = function (options) {
            return this.name === "mcp-test" ? Promise.resolve("denied") : check.call(this, options);
        };
    });
    await call("canvas_current", { sessionId }, true);
    await page.getByRole("button", { name: /文件夹需重新授权.*Agent 已连接/ }).click();
    await page.getByRole("button", { name: "断开连接", exact: true }).click();
}

try {
    execFileSync("go", ["build", "-o", executable, "./cmd/qisitv-connect"], { cwd: path.join(root, "backend") });
    const reservation = net.createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const { port } = reservation.address();
    await new Promise(resolve => reservation.close(resolve));
    assert.notEqual(port, 17372);
    const call = await openClient(port);
    const list = async () => (await call("canvas_list_sessions")).sessions;
    assert.equal((await list()).length, 0);
    const { pairingUrl, code } = await call("qisitv_pair");
    const counts = [];
    const page = await openWebsite(port, counts);
    await page.goto(site.href + new URL(pairingUrl).hash);
    const confirm = page.getByRole("button", { name: "确认连接", exact: true });
    await confirm.waitFor();
    assert(!page.url().includes(code));
    assert(await confirm.isDisabled());
    await page.getByRole("button", { name: "选择项目文件夹", exact: true }).click();
    await page.getByText("已连接 · mcp-test", { exact: true }).waitFor();
    assert.equal((await list()).length, 0);
    await confirm.click();
    await page.getByRole("button", { name: "断开连接", exact: true }).waitFor().catch(error => {
        console.error("Pairing did not finish", counts);
        throw error;
    });
    const sessions = await until(async () => {
        const active = await list();
        return active.length ? active : null;
    }, "pairing");
    assert.equal(sessions.length, 1);
    await checkCanvas(page, call, sessions[0].sessionId);
    await until(async () => (await list()).length === 0, "revocation");
    await page.reload();
    await page.goto(site.href + "#/agents");
    await page.getByRole("button", { name: "手动输入配对码" }).waitFor();
    assert.equal((await list()).length, 0);
    assert.deepEqual(counts, ["/pair", "/resume", "/unpair"]);
    console.log("PASS browser MCP: permission, graph, selection, revisions, resume, placement, clear detached frame, revocation");
} finally {
    await browser?.close();
    for (const process of children.reverse()) {
        if (process.exitCode !== null || process.signalCode !== null) continue;
        process.stdin.end();
        process.kill("SIGTERM");
        await once(process, "exit");
    }
    await fs.rm(tmp, { recursive: true, force: true });
}
