import { createClientId } from "@/lib/client-id";

export const SKETCH_DOCUMENT_FORMAT = "beeftv-sketch-v1" as const;
export const DEFAULT_SKETCH_WIDTH = 1600;
export const DEFAULT_SKETCH_HEIGHT = 1000;
const INITIAL_DRAWING_MAX_DIMENSION = 1600;

export type SketchBackground = "white" | "grid" | "dark";

export type SketchPoint = {
    x: number;
    y: number;
};

export type SketchElement =
    | { id: string; type: "brush"; color: string; strokeWidth: number; points: SketchPoint[] }
    | { id: string; type: "line" | "arrow"; color: string; strokeWidth: number; x1: number; y1: number; x2: number; y2: number }
    | { id: string; type: "rect" | "ellipse"; color: string; strokeWidth: number; x: number; y: number; width: number; height: number }
    | { id: string; type: "text"; color: string; fontSize: number; x: number; y: number; text: string };

export type SketchDocumentSnapshot = {
    format: typeof SKETCH_DOCUMENT_FORMAT;
    width: number;
    height: number;
    background: SketchBackground;
    backgroundImageDataUrl?: string;
    elements: SketchElement[];
};

type DrawingImageSource = {
    dataUrl: string;
    width: number;
    height: number;
    mimeType: string;
    name: string;
};

export function createEmptySketchDocument(background: SketchBackground = "white"): SketchDocumentSnapshot {
    return {
        format: SKETCH_DOCUMENT_FORMAT,
        width: DEFAULT_SKETCH_WIDTH,
        height: DEFAULT_SKETCH_HEIGHT,
        background,
        elements: [],
    };
}

export function createSketchDrawingFromImage(source: DrawingImageSource) {
    const scale = Math.min(1, INITIAL_DRAWING_MAX_DIMENSION / Math.max(1, source.width, source.height));
    const width = Math.max(320, Math.round(source.width * scale));
    const height = Math.max(240, Math.round(source.height * scale));
    const snapshot: SketchDocumentSnapshot = {
        format: SKETCH_DOCUMENT_FORMAT,
        width,
        height,
        background: "white",
        backgroundImageDataUrl: source.dataUrl,
        elements: [],
    };
    return { snapshot, pageId: "sketch-page" };
}

export function isSketchDocumentSnapshot(value: unknown): value is SketchDocumentSnapshot {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Partial<SketchDocumentSnapshot>;
    return candidate.format === SKETCH_DOCUMENT_FORMAT && Array.isArray(candidate.elements);
}

/** Editing must never discard unrecognised shapes or silently repair an old document. */
export function canEditSketchDocument(value: unknown): value is SketchDocumentSnapshot {
    if (!isSketchDocumentSnapshot(value)) return false;
    const finite = (...values: number[]) => values.every(Number.isFinite);
    const size = (n: number) => Number.isInteger(n) && n >= 64 && n <= 4096;
    if (!size(value.width) || !size(value.height) || !["white", "grid", "dark"].includes(value.background)) return false;
    if (value.backgroundImageDataUrl != null
        && (typeof value.backgroundImageDataUrl !== "string" || !value.backgroundImageDataUrl.startsWith("data:image/"))) return false;
    return value.elements.every((item) => {
        if (!item || typeof item.color !== "string" || typeof item.id !== "string") return false;
        if (item.type === "text") return typeof item.text === "string" && finite(item.x, item.y, item.fontSize);
        if (!finite(item.strokeWidth)) return false;
        switch (item.type) {
            case "brush": return Array.isArray(item.points) && item.points.length > 0
                && item.points.every((point) => !!point && finite(point.x, point.y));
            case "line": case "arrow": return finite(item.x1, item.y1, item.x2, item.y2);
            case "rect": case "ellipse": return finite(item.x, item.y, item.width, item.height);
            default: return false;
        }
    });
}

export function extractLegacyExcalidrawImageDataUrl(snapshot: unknown): string | undefined {
    if (!snapshot || typeof snapshot !== "object") return undefined;
    const files = (snapshot as { files?: Record<string, { dataURL?: unknown }> }).files;
    if (!files || typeof files !== "object") return undefined;
    for (const entry of Object.values(files)) {
        if (entry && typeof entry.dataURL === "string" && entry.dataURL.startsWith("data:image/")) {
            return entry.dataURL;
        }
    }
    return undefined;
}

export function parseSketchDocument(
    snapshot: unknown,
    options?: { legacyBackgroundDataUrl?: string | null; defaultBackground?: SketchBackground },
): { doc: SketchDocumentSnapshot; importedFromLegacy: boolean } {
    if (isSketchDocumentSnapshot(snapshot)) {
        const background: SketchBackground =
            snapshot.background === "grid" || snapshot.background === "dark" ? snapshot.background : "white";
        const width = typeof snapshot.width === "number" && Number.isFinite(snapshot.width) && snapshot.width >= 64
            ? Math.min(4096, Math.round(snapshot.width))
            : DEFAULT_SKETCH_WIDTH;
        const height = typeof snapshot.height === "number" && Number.isFinite(snapshot.height) && snapshot.height >= 64
            ? Math.min(4096, Math.round(snapshot.height))
            : DEFAULT_SKETCH_HEIGHT;
        const elements = snapshot.elements.filter((item): item is SketchElement => Boolean(item && typeof item === "object" && typeof (item as SketchElement).type === "string"));
        return {
            doc: {
                format: SKETCH_DOCUMENT_FORMAT,
                width,
                height,
                background,
                backgroundImageDataUrl:
                    typeof snapshot.backgroundImageDataUrl === "string" && snapshot.backgroundImageDataUrl.startsWith("data:image/")
                        ? snapshot.backgroundImageDataUrl
                        : undefined,
                elements,
            },
            importedFromLegacy: false,
        };
    }

    const legacyBg = options?.legacyBackgroundDataUrl?.startsWith("data:image/")
        ? options.legacyBackgroundDataUrl
        : extractLegacyExcalidrawImageDataUrl(snapshot);
    const base = createEmptySketchDocument(options?.defaultBackground ?? "white");
    if (legacyBg) {
        return {
            doc: { ...base, background: "white", backgroundImageDataUrl: legacyBg },
            importedFromLegacy: true,
        };
    }
    return { doc: base, importedFromLegacy: false };
}

export function isSketchEmpty(doc: SketchDocumentSnapshot): boolean {
    return doc.elements.length === 0 && !doc.backgroundImageDataUrl;
}

export function createSketchElementId(): string {
    return createClientId();
}

export function normalizeSketchRect(origin: SketchPoint, current: SketchPoint) {
    return {
        x: Math.min(origin.x, current.x),
        y: Math.min(origin.y, current.y),
        width: Math.abs(current.x - origin.x),
        height: Math.abs(current.y - origin.y),
    };
}

export function renderSketchToCanvas(
    context: CanvasRenderingContext2D,
    doc: SketchDocumentSnapshot,
    backgroundImage?: HTMLImageElement | null,
    options?: { forceWhiteBackground?: boolean },
) {
    const { width, height } = doc;
    context.save();
    context.clearRect(0, 0, width, height);

    const bgMode: SketchBackground = options?.forceWhiteBackground ? "white" : doc.background;
    if (bgMode === "dark") {
        context.fillStyle = "#18181b";
        context.fillRect(0, 0, width, height);
    } else {
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
    }

    if (bgMode === "grid") {
        context.fillStyle = "rgba(15, 23, 42, 0.16)";
        const step = 32;
        for (let y = step; y < height; y += step) {
            for (let x = step; x < width; x += step) {
                context.beginPath();
                context.arc(x, y, 1.5, 0, Math.PI * 2);
                context.fill();
            }
        }
    }

    if (backgroundImage && backgroundImage.naturalWidth > 0 && backgroundImage.naturalHeight > 0) {
        const scale = Math.min(width / backgroundImage.naturalWidth, height / backgroundImage.naturalHeight);
        const drawWidth = Math.round(backgroundImage.naturalWidth * scale);
        const drawHeight = Math.round(backgroundImage.naturalHeight * scale);
        const offsetX = Math.round((width - drawWidth) / 2);
        const offsetY = Math.round((height - drawHeight) / 2);
        context.drawImage(backgroundImage, offsetX, offsetY, drawWidth, drawHeight);
    }

    for (const element of doc.elements) {
        drawSketchElement(context, element);
    }
    context.restore();
}

export function drawSketchElement(context: CanvasRenderingContext2D, element: SketchElement) {
    context.save();
    context.strokeStyle = element.color;
    context.fillStyle = element.color;
    context.lineCap = "round";
    context.lineJoin = "round";

    switch (element.type) {
        case "brush": {
            context.lineWidth = element.strokeWidth;
            const points = element.points;
            if (!points.length) break;
            context.beginPath();
            if (points.length === 1) {
                context.arc(points[0].x, points[0].y, element.strokeWidth / 2, 0, Math.PI * 2);
                context.fill();
            } else {
                context.moveTo(points[0].x, points[0].y);
                for (let index = 1; index < points.length - 1; index += 1) {
                    const midX = (points[index].x + points[index + 1].x) / 2;
                    const midY = (points[index].y + points[index + 1].y) / 2;
                    context.quadraticCurveTo(points[index].x, points[index].y, midX, midY);
                }
                const last = points[points.length - 1];
                context.lineTo(last.x, last.y);
                context.stroke();
            }
            break;
        }
        case "line": {
            context.lineWidth = element.strokeWidth;
            context.beginPath();
            context.moveTo(element.x1, element.y1);
            context.lineTo(element.x2, element.y2);
            context.stroke();
            break;
        }
        case "arrow": {
            context.lineWidth = element.strokeWidth;
            context.beginPath();
            context.moveTo(element.x1, element.y1);
            context.lineTo(element.x2, element.y2);
            context.stroke();

            const angle = Math.atan2(element.y2 - element.y1, element.x2 - element.x1);
            const headLength = Math.max(14, element.strokeWidth * 3.2);
            context.beginPath();
            context.moveTo(element.x2, element.y2);
            context.lineTo(
                element.x2 - headLength * Math.cos(angle - Math.PI / 6),
                element.y2 - headLength * Math.sin(angle - Math.PI / 6),
            );
            context.moveTo(element.x2, element.y2);
            context.lineTo(
                element.x2 - headLength * Math.cos(angle + Math.PI / 6),
                element.y2 - headLength * Math.sin(angle + Math.PI / 6),
            );
            context.stroke();
            break;
        }
        case "rect": {
            context.lineWidth = element.strokeWidth;
            context.strokeRect(element.x, element.y, element.width, element.height);
            break;
        }
        case "ellipse": {
            context.lineWidth = element.strokeWidth;
            const rx = Math.abs(element.width) / 2;
            const ry = Math.abs(element.height) / 2;
            if (rx > 0 && ry > 0) {
                context.beginPath();
                context.ellipse(element.x + rx, element.y + ry, rx, ry, 0, 0, Math.PI * 2);
                context.stroke();
            }
            break;
        }
        case "text": {
            context.font = `600 ${element.fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
            context.textBaseline = "top";
            const lineHeight = Math.round(element.fontSize * 1.35);
            const lines = element.text.split(/\r?\n/);
            lines.forEach((line, index) => {
                context.fillText(line, element.x, element.y + index * lineHeight);
            });
            break;
        }
    }

    context.restore();
}
