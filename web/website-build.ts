import { resolve } from "node:path";
import type { HtmlTagDescriptor, Plugin, Rolldown } from "vite";

export const websiteBase = "/qisitv/";
const layout = ["layouts/user-layout.tsx", "components/layout/client-root-init.tsx"];
const shell = ["application.tsx", "stores/canvas/use-canvas-store.ts", "services/appearance-bootstrap.ts", ...layout];

function source(webDir: string, file: string) {
    return resolve(webDir, "src", file).replaceAll("\\", "/");
}

// Iterate the growing set once, even when the module graph has cycles.
function dependencies(seeds: string[], children: (id: string) => string[]) {
    const result = new Set(seeds);
    for (const id of result) for (const child of children(id)) result.add(child);
    return result;
}

function sharedChunks(webDir: string, ctx: Rolldown.ChunkingContext) {
    const names = new Map<string, string>();
    const src = (file: string) => source(webDir, file);
    const main = ctx.getModuleInfo(src("main.tsx"));
    const bootstrap = ctx.getModuleInfo(src("bootstrap-workspace.ts"));
    if (!main || !bootstrap) return names;

    // Selecting the storage namespace must precede store hydration. Never group
    // startup checks, engine pairing, or a lazy entry with later UI code.
    const imports = (id: string) => ctx.getModuleInfo(id)?.importedIds ?? [];
    const early = dependencies([main.id, ...main.dynamicallyImportedIds], imports);
    const steps = [
        ...bootstrap.dynamicallyImportedIds.map(id => [id]),
        layout.map(src),
        [src("pages/home/index.tsx")],
        [src("pages/canvas/index.tsx")],
        [src("pages/canvas/project.tsx")],
    ];
    // Only share a file when exactly the same steps use both modules.
    for (const [step, roots] of steps.entries()) {
        for (const id of dependencies(roots, imports)) {
            if (early.has(id) || ctx.getModuleInfo(id)?.dynamicImporters.length) continue;
            names.set(id, (names.get(id) ?? "workspace") + "-" + step);
        }
    }
    return names;
}

export function websiteSharedModules(webDir: string): Rolldown.CodeSplittingGroup {
    let names: Map<string, string> | undefined;
    return {
        debugName: "website-shared",
        test: /[\\/]web[\\/]src[\\/].+\.tsx?$/,
        minShareCount: 2,
        minSize: 0,
        name(id, ctx) {
            names ??= sharedChunks(webDir, ctx);
            return names.get(id) ?? null;
        },
    };
}

// An inert template keeps the first paint and the engine connection screen
// lightweight. The selected workspace fetches only its common JS and CSS;
// route code, styles and optional media still activate through normal imports.
export function preloadWebsiteShell(webDir: string): Plugin {
    const roots = new Set(shell.map(file => source(webDir, file)));
    return {
        name: "qisitv-website-shell",
        apply: "build",
        transformIndexHtml: {
            order: "post",
            handler(html, { bundle }) {
                if (!bundle) return;
                const entries = Object.values(bundle).flatMap(chunk =>
                    chunk.type === "chunk" && chunk.facadeModuleId && roots.has(chunk.facadeModuleId) ? [chunk.fileName] : []);
                const files = dependencies(entries, id => {
                    const chunk = bundle[id];
                    return chunk?.type === "chunk" ? [...chunk.imports, ...(chunk.viteMetadata?.importedCss ?? [])] : [];
                });
                const children: HtmlTagDescriptor[] = [];
                for (const file of files) {
                    const href = websiteBase + file;
                    if (!file.startsWith("static/") || html.includes(href)) continue;
                    if (file.endsWith(".js")) children.push({ tag: "link", attrs: { rel: "modulepreload", crossorigin: true, href } });
                    if (file.endsWith(".css")) children.push({ tag: "link", attrs: { rel: "preload", as: "style", crossorigin: true, href } });
                }
                return [{ tag: "template", attrs: { id: "qisitv-shell" }, injectTo: "body", children }];
            },
        },
    };
}
