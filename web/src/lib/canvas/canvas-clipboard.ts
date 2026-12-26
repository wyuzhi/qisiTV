import { mediaFileExtension } from "./canvas-media-download";
import { isTextEditableTarget } from "../backspace-navigation-guard";

// 只有真正的浮层才接管剪贴板。画布内的普通控件（缩放、工具栏按钮等）被点击后
// 焦点会留在按钮上，但 Ctrl/Cmd+V 仍应把内容贴到画布。
const CLIPBOARD_OVERLAY_SELECTOR = "[data-director-workbench], .ant-modal-wrap, .ant-drawer, .ant-popover, .ant-dropdown, .ant-select-dropdown, [role='dialog'], [role='menu']";

export const CANVAS_NODES_CLIPBOARD_PREFIX = "open-ai-canvas-nodes:";
export const CANVAS_NODES_JSON_CLIPBOARD_PREFIX = "open-ai-canvas-nodes-json:";

export function ownsCanvasClipboard(target: unknown, activeElement: unknown): boolean {
    return ![target, activeElement].some(value => {
        if (isTextEditableTarget(value)) return true;
        const element = value as { closest?: (selector: string) => unknown } | null;
        return Boolean(element?.closest?.(CLIPBOARD_OVERLAY_SELECTOR));
    });
}

export function isCanvasNodeClipboardMarker(value: string): boolean {
    const text = value.trim();
    return text.startsWith(CANVAS_NODES_CLIPBOARD_PREFIX) || text.startsWith(CANVAS_NODES_JSON_CLIPBOARD_PREFIX);
}

export type ClipboardFiles = { files: File[]; unreadable: number };

function plainTextFromHtml(html: string) {
    if (!html) return "";
    // A detached template keeps pasted markup inert, including external resources.
    const template = document.createElement("template");
    template.innerHTML = html;
    template.content.querySelectorAll("script,style,noscript").forEach(element => element.remove());
    template.content.querySelectorAll("br,p,div,li,tr").forEach(element => element.after("\n"));
    return template.content.textContent?.replace(/\n+$/, "") || "";
}

function eventSnapshot(data: DataTransfer | null): ClipboardFiles | string {
    if (!data) return "";
    // These are two views of one paste. Snapshot both before the event expires.
    const files = Array.from(data.files || []);
    const items = Array.from(data.items || []).filter(item => item.kind === "file");
    if (files.length || items.length) {
        const fromItems = items.map(item => item.getAsFile()).filter((file): file is File => !!file);
        const batch = files.length >= fromItems.length ? files : fromItems;
        return { files: batch, unreadable: Math.max(files.length, items.length) - batch.length };
    }
    return data.getData("text/plain") || plainTextFromHtml(data.getData("text/html"));
}

async function readItems(items: ClipboardItem[]): Promise<ClipboardFiles | string> {
    const files: File[] = [];
    let unreadable = 0;
    let text = "";
    for (const item of items) {
        try {
            const hasText = item.types.includes("text/plain");
            const value = hasText ? await item.getType("text/plain").then(blob => blob.text()).catch(() => "") : "";
            if (items.length === 1 && isCanvasNodeClipboardMarker(value)) return value;
            const type = item.types.find(t => /^(video|audio)\//.test(t))
                || item.types.find(t => t.startsWith("image/"))
                || item.types.find(t => t === "text/markdown" || t === "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
            if (!type) {
                const html = !value && item.types.includes("text/html") ? await (await item.getType("text/html")).text() : "";
                const content = value || plainTextFromHtml(html);
                if (!content) {
                    // Only treat empty items as unreadable when the browser advertised a text payload.
                    if (hasText || item.types.includes("text/html")) unreadable++;
                } else if (items.length === 1) text = content;
                else files.push(new File([content], `clipboard-text-${files.length + 1}.txt`, { type: "text/plain" }));
                continue;
            }
            const blob = await item.getType(type);
            const ext = mediaFileExtension(type) || (type === "text/markdown" ? "md" : type.startsWith("application/") ? "docx" : "");
            const suffix = files.length ? `-${files.length + 1}` : "";
            const name = `clipboard-${type.split("/")[0]}${suffix}${ext ? "." + ext : ""}`;
            files.push(blob instanceof File && blob.name ? blob : new File([blob], name, { type }));
        } catch {
            // One unreadable item must not discard earlier files or enable replacement.
            unreadable++;
        }
    }
    return files.length || unreadable ? { files, unreadable } : text;
}

export async function readCanvasClipboard(event: ClipboardEvent | null | undefined, clipboard: Pick<Clipboard, "read" | "readText"> | undefined): Promise<ClipboardFiles | string> {
    if (event) return eventSnapshot(event.clipboardData);
    if (clipboard?.read) {
        try {
            return readItems(await clipboard.read());
        } catch (error) {
            if (!clipboard.readText) throw error;
        }
    }
    return clipboard?.readText ? clipboard.readText() : "";
}
