import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";

const run = promisify(execFile);
const assetNames = ["planner.wasm", "wasm_exec.js", "LICENSE-Go.txt", "LICENSE-x-image.txt"] as const;
type AssetName = typeof assetNames[number];

async function compilePlanner(backend: string): Promise<Record<AssetName, Buffer>> {
    const dir = await mkdtemp(join(tmpdir(), "qisitv-timeline-planner-"));
    try {
        const binary = join(dir, "planner.wasm");
        const options = { cwd: backend, env: { ...process.env, GOOS: "js", GOARCH: "wasm", CGO_ENABLED: "0" } };
        await run("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", binary, "./cmd/timeline-planner-wasm"], options);
        const goRoot = (await run("go", ["env", "GOROOT"], options)).stdout.trim();
        const imageModule = (await run("go", ["list", "-m", "-f", "{{.Dir}}", "golang.org/x/image"], options)).stdout.trim();
        return {
            "planner.wasm": await readFile(binary),
            "wasm_exec.js": await readFile(join(goRoot, "lib/wasm/wasm_exec.js")),
            "LICENSE-Go.txt": await readFile(join(goRoot, "LICENSE")),
            "LICENSE-x-image.txt": await readFile(join(imageModule, "LICENSE")),
        };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

export function timelinePlannerPlugin(webDir: string): Plugin {
    const backend = resolve(webDir, "../backend");
    let website = false;
    let pending: ReturnType<typeof compilePlanner> | undefined;
    function assets() {
        pending ??= compilePlanner(backend).catch(error => {
            pending = undefined;
            throw error;
        });
        return pending;
    }
    return {
        name: "qisitv-browser-timeline-planner",
        configResolved(config) {
            website = config.env.VITE_QISITV_ENGINE === "1" || config.env.VITE_QISITV_BROWSER_ONLY === "1";
        },
        configureServer(server) {
            if (!website) return;
            const prefix = server.config.base + "timeline-planner/";
            server.watcher.add([join(backend, "internal/editing"), join(backend, "cmd/timeline-planner-wasm")]);
            server.watcher.on("change", path => {
                if (path.endsWith(".go") && path.startsWith(backend)) pending = undefined;
            });
            server.middlewares.use((req, res, next) => {
                const path = req.url?.split("?")[0] ?? "";
                const name = assetNames.find(asset => path === prefix + asset);
                if (!name || (req.method !== "GET" && req.method !== "HEAD")) return next();
                void assets().then(files => {
                    res.setHeader("Content-Type", name === "planner.wasm" ? "application/wasm" : name.endsWith(".js") ? "text/javascript" : "text/plain");
                    res.setHeader("Cache-Control", "no-cache");
                    res.end(req.method === "HEAD" ? undefined : files[name]);
                }).catch(next);
            });
        },
        async generateBundle() {
            if (!website) return;
            for (const [name, source] of Object.entries(await assets())) {
                this.emitFile({ type: "asset", fileName: "timeline-planner/" + name, source });
            }
        },
    };
}
