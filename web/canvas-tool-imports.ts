import { posix, resolve } from "node:path";
import { parseSync, Visitor, type Plugin } from "vite";

// WebKit 可在刷新后继续复用同一模块的失败记录。只在下一次主动打开时换地址。
// 路径来自本次构建的静态导入，标签页仅记录失败次数。存储受限时仍可在当前页面重试。
const retryRuntime = `
const __qisiToolAttempts = new Map();
function __qisiToolImport(path, first) {
    const key = "qisitv:tool-import:" + path;
    let count = __qisiToolAttempts.get(path);
    if (count == null) {
        try { count = Number(sessionStorage.getItem(key)); } catch {}
        if (!Number.isSafeInteger(count) || count < 0 || count > 1000000) count = 0;
    }
    const request = count ? import(path + "?qisi_retry=" + count) : first();
    return request.catch(error => {
        __qisiToolAttempts.set(path, count + 1);
        try { sessionStorage.setItem(key, String(count + 1)); } catch {}
        throw error;
    });
}
`;

/** 只处理使用 lazyCanvasTool 的 TSX 动态入口。保留原生 import 和 Vite 的 CSS / 依赖预载。 */
export function canvasToolImports(webDir: string): Plugin {
    const loader = resolve(webDir, "src/components/canvas/lazy-canvas-tool.tsx").replaceAll("\\", "/");
    return {
        name: "qisitv-canvas-tool-imports",
        apply: "build",
        enforce: "post",
        renderChunk: {
            order: "post",
            handler(code, chunk, _options, meta) {
                if (!chunk.dynamicImports.length) return;
                const tools = new Set<string>();
                for (const importer of this.getModuleInfo(loader)?.importers ?? []) {
                    if (!chunk.moduleIds.includes(importer)) continue;
                    for (const id of this.getModuleInfo(importer)?.dynamicallyImportedIds ?? []) {
                        if (id.endsWith(".tsx")) tools.add(id);
                    }
                }
                if (!tools.size) return;
                const paths = new Set<string>();
                for (const file of chunk.dynamicImports) {
                    const target = meta.chunks[file];
                    // 多处复用的工具可能没有独立的 facadeModuleId。
                    if (!target?.moduleIds.some(id => tools.has(id)) || posix.dirname(file) !== posix.dirname(chunk.fileName)) continue;
                    paths.add("./" + posix.basename(file));
                }
                if (!paths.size) return;

                const edits: { start: number; end: number; path: string }[] = [];
                const { program } = parseSync(chunk.fileName, code);
                new Visitor({
                    ImportExpression({ start, end, source }) {
                        if (source.type === "Literal" && typeof source.value === "string" && paths.has(source.value)) {
                            edits.push({ start, end, path: source.value });
                        }
                    },
                }).visit(program);
                if (!edits.length) return;
                for (const { start, end, path } of edits.reverse()) {
                    const call = `__qisiToolImport(${JSON.stringify(path)}, () => ${code.slice(start, end)})`;
                    code = code.slice(0, start) + call + code.slice(end);
                }
                return { code: code + retryRuntime, map: null };
            },
        },
    };
}
