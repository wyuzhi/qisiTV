import { useSyncExternalStore } from "react";

import { isProtectedResourceFileUrl, resourceFileUrl, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { resolveImageUrl } from "@/services/image-storage";
import { readAuthenticatedMediaBlob } from "@/services/authenticated-media";
import type { ReferenceImage } from "@/types/image";

/** 调色参数，单位与 CSS filter 一致（百分比 / 度） */
export type CanvasColorGrade = {
    brightness: number;
    contrast: number;
    saturate: number;
    hueRotate: number;
};

export const DEFAULT_COLOR_GRADE: CanvasColorGrade = { brightness: 100, contrast: 100, saturate: 100, hueRotate: 0 };

export type CanvasColorGradePreset = {
    id: string;
    label: string;
    swatch: string;
    grade: CanvasColorGrade;
};

export const COLOR_GRADE_PRESETS: CanvasColorGradePreset[] = [
    { id: "original", label: "原图", swatch: "linear-gradient(135deg, #e5e7eb 0%, #9ca3af 100%)", grade: { brightness: 100, contrast: 100, saturate: 100, hueRotate: 0 } },
    { id: "vivid", label: "清透提亮", swatch: "linear-gradient(135deg, #fef3c7 0%, #93c5fd 100%)", grade: { brightness: 112, contrast: 108, saturate: 118, hueRotate: 0 } },
    { id: "warmFilm", label: "暖阳胶片", swatch: "linear-gradient(135deg, #fbbf24 0%, #d97706 100%)", grade: { brightness: 104, contrast: 112, saturate: 115, hueRotate: -10 } },
    { id: "coolCinema", label: "电影冷青", swatch: "linear-gradient(135deg, #38bdf8 0%, #1e3a5f 100%)", grade: { brightness: 96, contrast: 116, saturate: 92, hueRotate: 14 } },
    { id: "softMatte", label: "柔光低饱", swatch: "linear-gradient(135deg, #d6d3d1 0%, #a8a29e 100%)", grade: { brightness: 106, contrast: 90, saturate: 76, hueRotate: -4 } },
    { id: "mono", label: "黑白纪实", swatch: "linear-gradient(135deg, #f3f4f6 0%, #171717 100%)", grade: { brightness: 102, contrast: 122, saturate: 0, hueRotate: 0 } },
];

export function isNeutralColorGrade(grade: CanvasColorGrade) {
    return grade.brightness === 100 && grade.contrast === 100 && grade.saturate === 100 && grade.hueRotate === 0;
}

export function sameColorGrade(left: CanvasColorGrade, right: CanvasColorGrade) {
    return left.brightness === right.brightness
        && left.contrast === right.contrast
        && left.saturate === right.saturate
        && left.hueRotate === right.hueRotate;
}

/**
 * 预览（img 的 CSS filter）与导出（canvas 的 ctx.filter）共用同一个字符串。
 * 两处各写一份的话，用户看到的和生成用的就会悄悄不一致。
 */
export function colorGradeCssFilter(grade: CanvasColorGrade) {
    return `brightness(${grade.brightness}%) contrast(${grade.contrast}%) saturate(${grade.saturate}%) hue-rotate(${grade.hueRotate}deg)`;
}

// 原地调色实时预览：单节点外置订阅，拖滑杆时只重绘目标图片节点，不触发整张画布重渲染。
type LiveColorGradePreview = { nodeId: string; filter: string } | null;
let liveColorGradePreview: LiveColorGradePreview = null;
const liveColorGradeListeners = new Set<() => void>();

function emitLiveColorGradePreview() {
    for (const listener of liveColorGradeListeners) listener();
}

function subscribeLiveColorGradePreview(listener: () => void) {
    liveColorGradeListeners.add(listener);
    return () => { liveColorGradeListeners.delete(listener); };
}

export function setLiveColorGradePreview(nodeId: string, grade: CanvasColorGrade | null) {
    const nextFilter = grade && !isNeutralColorGrade(grade) ? colorGradeCssFilter(grade) : "";
    const next: LiveColorGradePreview = nextFilter ? { nodeId, filter: nextFilter } : null;
    if (liveColorGradePreview?.nodeId === next?.nodeId && liveColorGradePreview?.filter === next?.filter) return;
    liveColorGradePreview = next;
    emitLiveColorGradePreview();
}

export function clearLiveColorGradePreview(nodeId?: string) {
    if (!liveColorGradePreview) return;
    if (nodeId && liveColorGradePreview.nodeId !== nodeId) return;
    liveColorGradePreview = null;
    emitLiveColorGradePreview();
}

export function useLiveColorGradeFilter(nodeId: string): string | undefined {
    return useSyncExternalStore(
        subscribeLiveColorGradePreview,
        () => (liveColorGradePreview?.nodeId === nodeId ? liveColorGradePreview.filter : undefined),
        () => undefined,
    );
}

// 同一张图 + 同一组参数在一次会话内只上传一次。
// 不做跨会话缓存：那需要往节点 metadata 回写，而构建参考图的路径拿不到写入通道。
const publishedCache = new Map<string, { url: string; storageKey: string; type: string }>();

function cacheKey(url: string, storageKey: string | undefined, grade: CanvasColorGrade) {
    return `${storageKey || ""}|${url}|${grade.brightness}|${grade.contrast}|${grade.saturate}|${grade.hueRotate}`;
}

async function resolveReadableGradeSourceUrl(url: string, storageKey?: string) {
    if (storageKey || isProtectedResourceFileUrl(url)) {
        const resolved = await resolveImageUrl(storageKey, url, { cacheMiss: true });
        if (resolved) return resolved;
    }
    return url;
}

async function renderGradedCanvas(url: string, grade: CanvasColorGrade, storageKey?: string) {
    const resolved = await resolveReadableGradeSourceUrl(url, storageKey);
    const objectUrl = !resolved.startsWith("blob:") && !resolved.startsWith("data:")
        ? URL.createObjectURL(await readAuthenticatedMediaBlob(resolved)) : undefined;
    const readableUrl = objectUrl || resolved;
    const image = new Image();
    try {
        await new Promise<void>((resolve, reject) => {
            image.onload = () => resolve();
            image.onerror = () => reject(new Error("源图无法读取（可能不允许跨域）"));
            image.src = readableUrl;
        });
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }

    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布上下文");
    // ctx.filter 在少数浏览器上不存在——那会静默导出一张未调色的图，
    // 与用户看到的预览不一致。宁可明确失败。
    if (!("filter" in ctx)) throw new Error("当前浏览器不支持导出调色结果，请换用 Chrome / Edge");
    ctx.filter = colorGradeCssFilter(grade);
    ctx.drawImage(image, 0, 0);
    return canvas;
}

async function renderGradedBlob(url: string, grade: CanvasColorGrade, storageKey?: string) {
    const canvas = await renderGradedCanvas(url, grade, storageKey);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("调色结果导出失败");
    return { blob, width: canvas.width, height: canvas.height };
}

/** 将源图按给定调色参数在本地原尺寸渲染为 PNG Blob（供原地调色保存新图与参考图上传复用）。 */
export async function renderColorGradedBlob(source: { url: string; storageKey?: string }, grade: CanvasColorGrade) {
    return renderGradedBlob(source.url, grade, source.storageKey);
}

/**
 * 把调色节点的参考图落地成真实资源——照 resolveCanvasDrawingReference 的做法：
 * 本地渲染 → 上传 → 换成 storageKey/url，让下游按普通图片消费。
 *
 * 只在生成真正要用它时才调用（见 canvas-node-generation），所以拖滑杆调参数不会产生上传。
 */
export async function resolveCanvasColorGradeReference(image: ReferenceImage): Promise<ReferenceImage> {
    const source = image.source;
    if (!source || source.kind !== "colorgrade") return image;

    const key = cacheKey(source.url, source.storageKey, source.grade);
    const cached = publishedCache.get(key);
    if (cached) return { ...image, dataUrl: "", url: cached.url, storageKey: cached.storageKey, type: cached.type };

    try {
        const render = await renderGradedBlob(source.url, source.grade, source.storageKey);
        const resource = await uploadResourceFile(render.blob, "image", {
            width: render.width,
            height: render.height,
            fileName: `colorgrade-${image.id}.png`,
        });
        const storageKey = resourceStorageKey(resource.id);
        const url = resource.publicUrl || resourceFileUrl(resource.id);
        const type = resource.mimeType || "image/png";
        publishedCache.set(key, { url, storageKey, type });
        return { ...image, dataUrl: "", url, storageKey, type };
    } catch (error) {
        throw new Error(error instanceof Error ? `调色参考图生成失败：${error.message}` : "调色参考图生成失败");
    }
}
