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

    const lines: string[] = [];
    for (const paragraph of text.split(/\r?\n/)) {
        let line = "";
        for (const char of paragraph) {
            if (line && ctx.measureText(line + char).width > lineWidth) {
                lines.push(line);
                line = "";
            }
            line += char;
        }
        lines.push(line);
    }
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
