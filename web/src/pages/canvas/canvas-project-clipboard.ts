type PastePosition = { x: number; y: number };

/**
 * 右键粘贴：画布里复制的节点优先；否则读系统剪贴板里的图片或媒体。
 * 两者都没有时提示读不到内容。
 */
export async function pasteCanvasAtPosition(
    position: PastePosition,
    options: {
        shouldPreferCopiedNodes: () => boolean;
        pasteCopiedNodes: (position: PastePosition) => boolean;
        pasteSystemClipboard: (position: PastePosition) => Promise<boolean> | boolean;
        warn: (content: string) => void;
    },
) {
    if (options.shouldPreferCopiedNodes() && options.pasteCopiedNodes(position)) return;
    try {
        if (!await options.pasteSystemClipboard(position)) {
            options.warn("未读取到可粘贴的内容，请尝试快捷键粘贴或直接拖入文件");
        }
    } catch {
        options.warn("无法读取剪贴板，请允许访问或直接拖入文件");
    }
}
