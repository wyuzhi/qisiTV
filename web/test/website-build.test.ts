import { expect, test } from "bun:test";
import type { IndexHtmlTransformContext, Rolldown } from "vite";
import { preloadWebsiteShell, websiteSharedModules } from "../website-build";

test("website chunks keep preflight, storage and route boundaries independent", () => {
    const modules = new Map<string, { id: string; importedIds: string[]; dynamicallyImportedIds: string[]; dynamicImporters: string[] }>();
    const src = (path: string) => "/web/src/" + path;
    function add(file: string, imports: string[], dynamic: string[] = [], lazy = false) {
        modules.set(src(file), {
            id: src(file), importedIds: imports.map(src), dynamicallyImportedIds: dynamic.map(src),
            dynamicImporters: lazy ? [src("main.tsx")] : [],
        });
    }
    add("main.tsx", ["identity.ts"], ["bootstrap-workspace.ts", "pair.ts"]);
    add("pair.ts", ["bridge.ts"]);
    add("bootstrap-workspace.ts", [], ["hydrate.ts", "application.tsx"]);
    add("hydrate.ts", ["projects.ts", "identity.ts"]);
    add("application.tsx", ["ui.ts", "identity.ts", "bridge.ts"]);
    add("pages/home/index.tsx", ["header.ts", "ui.ts"]);
    add("pages/canvas/project.tsx", ["ui.ts", "editor.ts", "optional.ts"]);
    add("optional.ts", [], [], true);
    add("ui.ts", ["common.ts"]);
    add("common.ts", ["ui.ts"]);

    const ctx = { getModuleInfo: (id: string) => modules.get(id) ?? null } as Rolldown.ChunkingContext;
    const group = websiteSharedModules("/web").name;
    if (typeof group !== "function") throw new Error("expected a module group function");
    const name = (file: string) => group(src(file), ctx);
    for (const file of ["main.tsx", "identity.ts", "bridge.ts", "hydrate-worker.ts", "optional.ts"]) expect(name(file)).toBeNull();
    expect(name("common.ts")).toBeTruthy();
    expect(name("common.ts")).toBe(name("ui.ts"));
    expect(new Set(["projects.ts", "header.ts", "editor.ts", "ui.ts"].map(name)).size).toBe(4);
});

test("website loading hints are inert, deduplicated and limited to the shared static UI", async () => {
    const transform = preloadWebsiteShell("/web").transformIndexHtml;
    if (!transform || typeof transform !== "object" || !("handler" in transform)) throw new Error("expected a post-build HTML hook");
    const bundle = {
        "static/app.js": {
            type: "chunk", fileName: "static/app.js", facadeModuleId: "/web/src/application.tsx",
            imports: ["static/part.js", "static/already.js", "external", "static/engine.wasm"],
            dynamicImports: ["static/media.js"],
            viteMetadata: { importedCss: new Set(["static/app.css"]) },
        },
        "static/part.js": { type: "chunk", imports: ["static/app.js"] },
        "static/media.js": { type: "chunk", facadeModuleId: "/web/src/video.ts", imports: [] },
    };
    const result = await transform.handler('<link href="/qisitv/static/already.js">', { bundle } as unknown as IndexHtmlTransformContext);
    expect(result).toEqual([{
        tag: "template",
        attrs: { id: "qisitv-shell" },
        injectTo: "body",
        children: [
            { tag: "link", attrs: { rel: "modulepreload", crossorigin: true, href: "/qisitv/static/app.js" } },
            { tag: "link", attrs: { rel: "modulepreload", crossorigin: true, href: "/qisitv/static/part.js" } },
            { tag: "link", attrs: { rel: "preload", as: "style", crossorigin: true, href: "/qisitv/static/app.css" } },
        ],
    }]);
});
