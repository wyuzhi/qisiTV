import { buildCanvasMediaDownloadFileName, firstKnownMediaMimeType } from "@/lib/canvas/canvas-media-download";
import { extractOwnedResourceId } from "@/lib/canvas/canvas-resource-id";
import { downloadOwnedOrBrowserMedia, isWailsNativeShell, mediaSaveNotice, saveOwnedOrBrowserBlob } from "@/services/desktop-media-save";
import { CanvasNodeType } from "@/types/canvas";

export async function saveOriginalImage(
    target: { storageKey?: string; content?: string; mimeType?: string },
    title: string,
    measuredType: string | undefined,
    loadOriginal: () => Promise<Blob>,
) {
    const resourceId = extractOwnedResourceId(target.storageKey, target.content);
    const blob = resourceId && isWailsNativeShell() ? undefined : await loadOriginal();
    const fileName = buildCanvasMediaDownloadFileName({
        type: CanvasNodeType.Image,
        title,
        metadata: { mimeType: firstKnownMediaMimeType(blob?.type, target.mimeType, measuredType), content: target.content },
    });
    const status = blob ? await saveOwnedOrBrowserBlob(fileName, blob) : await downloadOwnedOrBrowserMedia({ fileName, resourceId });
    return mediaSaveNotice(status, "已保存原图");
}
