import type { TimelineSubtitleOutputStyle } from "@/types/timeline";
import { resolveTimelineSubtitleStyle } from "./timeline-subtitle-presets";

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
}

const CJK_PREFERRED_BREAK_PUNCTUATION = new Set(["，", "。", "！", "？", "；", "：", "、"]);
const ASCII_PREFERRED_BREAK_CHARS = new Set([",", ".", "!", "?", ";", ":", " "]);
const NO_LINE_START_PUNCTUATION = new Set(["，", "。", "！", "？", "；", "：", "、", "）", "》", "」", "』", "”", ",", ".", "!", "?", ";", ":", ")"]);

export function wrapSubtitleLines(
    text: string,
    measureWidth: (value: string) => number,
    maxLineWidth: number,
): string[] {
    const lines: string[] = [];
    for (const paragraph of text.split(/\r?\n/)) {
        const chars = Array.from(paragraph);
        if (!chars.length) {
            lines.push("");
            continue;
        }
        let start = 0;
        while (start < chars.length) {
            const remaining = chars.slice(start).join("");
            if (measureWidth(remaining) <= maxLineWidth) {
                lines.push(remaining.trimEnd());
                break;
            }
            let fitEnd = start + 1;
            while (fitEnd < chars.length && measureWidth(chars.slice(start, fitEnd + 1).join("")) <= maxLineWidth) {
                fitEnd += 1;
            }
            const fitLen = fitEnd - start;
            const minPreferredEnd = start + Math.max(1, Math.floor(fitLen * 0.35));
            let breakAt = -1;
            for (let idx = fitEnd; idx >= minPreferredEnd; idx -= 1) {
                if (CJK_PREFERRED_BREAK_PUNCTUATION.has(chars[idx - 1]) && (idx >= chars.length || !NO_LINE_START_PUNCTUATION.has(chars[idx]))) {
                    breakAt = idx;
                    break;
                }
            }
            if (breakAt === -1) {
                for (let idx = fitEnd; idx >= minPreferredEnd; idx -= 1) {
                    if (ASCII_PREFERRED_BREAK_CHARS.has(chars[idx - 1])) {
                        breakAt = idx;
                        break;
                    }
                }
            }
            if (breakAt === -1) {
                breakAt = fitEnd;
                while (breakAt > start + 1 && breakAt < chars.length && NO_LINE_START_PUNCTUATION.has(chars[breakAt])) {
                    breakAt -= 1;
                }
                if (
                    breakAt > start + 2 &&
                    breakAt + 1 < chars.length &&
                    CJK_PREFERRED_BREAK_PUNCTUATION.has(chars[breakAt + 1]) &&
                    !NO_LINE_START_PUNCTUATION.has(chars[breakAt - 1])
                ) {
                    breakAt -= 1;
                }
            }
            lines.push(chars.slice(start, breakAt).join("").trimEnd());
            start = breakAt;
            while (start < chars.length && chars[start] === " ") start += 1;
        }
    }
    return lines;
}

/** Rasterize with the browser's installed fallback fonts; FFmpeg's virtual FS has no system fonts. */
export async function rasterizeTimelineSubtitle(
    text: string,
    width: number,
    height: number,
    style?: TimelineSubtitleOutputStyle | null,
): Promise<Uint8Array> {
    await document.fonts.ready;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建字幕图像");
    const resolved = resolveTimelineSubtitleStyle(style);
    // Same output geometry as native editing/native.go; preserve explicit lines.
    const baseFontSize = Math.min(height / 24, width / 18);
    const fontSize = Math.max(1, Math.round(baseFontSize * resolved.fontScale));
    const marginX = Math.max(1, Math.round(width * 0.08));
    const marginY = Math.max(1, Math.round(height * 0.07));
    const lineWidth = Math.max(1, width - 2 * marginX);
    const lineStep = fontSize * 1.35;
    ctx.font = `600 ${fontSize}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";

    const lines = wrapSubtitleLines(text, (value) => ctx.measureText(value).width, lineWidth);
    const blockHeight = lines.length * lineStep;
    if (blockHeight > height * 0.8) throw new Error("字幕过长，请拆分后导出");

    const computeLineBottomY = (index: number) => {
        if (resolved.position === "top") {
            return marginY + fontSize + index * lineStep;
        }
        if (resolved.position === "center") {
            const topY = (height - blockHeight) / 2;
            return topY + fontSize + index * lineStep;
        }
        return height - marginY - (lines.length - index - 1) * lineStep;
    };

    if (resolved.boxFill) {
        const padX = Math.max(8, Math.round(fontSize * 0.45));
        const padY = Math.max(4, Math.round(fontSize * 0.22));
        const radius = Math.max(4, Math.round(fontSize * 0.22));
        ctx.fillStyle = resolved.boxFill;
        lines.forEach((line, index) => {
            if (!line.trim()) return;
            const measured = Math.min(lineWidth, ctx.measureText(line).width);
            const yBottom = computeLineBottomY(index);
            const rectX = (width - measured) / 2 - padX;
            const rectY = yBottom - fontSize - padY * 0.65;
            const rectW = measured + padX * 2;
            const rectH = fontSize + padY * 1.65;
            drawRoundedRect(ctx, rectX, rectY, rectW, rectH, radius);
            ctx.fill();
        });
    }

    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const strokeWidth = resolved.strokeFactor > 0 ? Math.max(2, (fontSize / 12) * resolved.strokeFactor) : 0;

    lines.forEach((line, index) => {
        const y = computeLineBottomY(index);
        if (resolved.shadowColor) {
            ctx.save();
            ctx.shadowColor = resolved.shadowColor;
            ctx.shadowBlur = Math.max(4, fontSize * 0.25);
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = Math.max(1, fontSize * 0.06);
            ctx.fillStyle = resolved.fillColor;
            ctx.fillText(line, width / 2, y);
            ctx.restore();
        }
        if (strokeWidth > 0 && resolved.strokeColor !== "transparent") {
            ctx.strokeStyle = resolved.strokeColor;
            ctx.lineWidth = strokeWidth;
            ctx.strokeText(line, width / 2, y);
        }
        ctx.fillStyle = resolved.fillColor;
        ctx.fillText(line, width / 2, y);
    });

    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("字幕图像编码失败"))), "image/png"));
    return new Uint8Array(await blob.arrayBuffer());
}
