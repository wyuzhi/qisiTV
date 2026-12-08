import { publicAssetUrl } from "@/lib/public-asset";
import type { CanvasFolderTheme } from "@/types/canvas";
import { resolveEmbeddedAssetUrl } from "@/lib/embedded-runtime";

const DEFAULT_FOLDER_COVER = publicAssetUrl("images/canvas/folder-default-cover.webp");

export function resolveCanvasFolderTheme(_value?: string): CanvasFolderTheme {
    return "aurora";
}

export function resolveCanvasFolderThemeCover(_theme?: string, customCover?: string) {
    const custom = customCover?.trim();
    if (custom) return resolveEmbeddedAssetUrl(custom);
    return resolveEmbeddedAssetUrl(DEFAULT_FOLDER_COVER);
}
