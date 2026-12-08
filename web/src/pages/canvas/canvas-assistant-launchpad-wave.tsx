import { useEffect, useRef } from "react";

const ROW_COUNT = 36;
const COLUMN_COUNT = 65;
const GRID_SPACING = 0.8;
const WAVE_SPEED = 1.85;

function drawWave(
    context: CanvasRenderingContext2D,
    points: Float32Array,
    width: number,
    height: number,
    seconds: number,
) {
    const focalLength = Math.min(width * 0.88, height * 1.36);
    const horizon = height * 0.12;
    const cameraHeight = 2.05;
    const travel = seconds * WAVE_SPEED / GRID_SPACING;
    const completeRows = Math.floor(travel);
    const partialRow = travel - completeRows;

    context.clearRect(0, 0, width, height);
    for (let row = 0; row < ROW_COUNT; row++) {
        const depth = 0.36 + (row + partialRow) * GRID_SPACING;
        const perspective = focalLength / (depth + 1);
        for (let column = 0; column < COLUMN_COUNT; column++) {
            const x = (column - (COLUMN_COUNT - 1) / 2) * GRID_SPACING;
            const elevation = 0.48 * Math.sin(x * 0.44 + depth * 0.62 - seconds * 1.6)
                + 0.20 * Math.cos(x * 0.80 - depth * 0.5 + seconds * 1.1);
            const vertex = (row * COLUMN_COUNT + column) * 2;
            points[vertex] = width / 2 + x * perspective;
            points[vertex + 1] = horizon + (cameraHeight - elevation) * perspective;
        }
    }

    context.strokeStyle = "#d2d2d2";
    context.lineWidth = 1;
    for (let row = ROW_COUNT - 2; row >= 0; row--) {
        const rowDepth = row + partialRow;
        // Fade rows at both edges so recycling them never produces a visible jump.
        const visibility = Math.min(rowDepth / 6, 1) * (1 - rowDepth / (ROW_COUNT - 1)) ** 1.8;
        const firstColumn = 1 + ((row - completeRows) & 1);
        context.globalAlpha = visibility * 0.39;
        context.beginPath();
        for (let column = firstColumn; column < COLUMN_COUNT - 1; column += 2) {
            const vertex = (row * COLUMN_COUNT + column) * 2;
            const next = vertex + COLUMN_COUNT * 2;
            context.moveTo(points[next - 2], points[next - 1]);
            context.lineTo(points[vertex], points[vertex + 1]);
            context.lineTo(points[next + 2], points[next + 3]);
        }
        context.stroke();
    }
    context.globalAlpha = 1;
}

export function CanvasAssistantLaunchpadWave() {
    const canvasRef = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        if (!canvas || !context) return;

        const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
        const points = new Float32Array(ROW_COUNT * COLUMN_COUNT * 2);
        let width = 0;
        let height = 0;
        let inView = false;
        let frame: number | undefined;
        let previousTime: number | undefined;
        let sceneTime = 1.3;

        const canDraw = () => inView && !document.hidden && width > 0 && height > 0;
        const shouldAnimate = () => canDraw() && !reducedMotion.matches;

        const animate = (now: number) => {
            frame = undefined;
            if (!shouldAnimate()) {
                previousTime = undefined;
                return;
            }
            if (previousTime !== undefined) sceneTime += Math.min((now - previousTime) / 1000, 0.05);
            previousTime = now;
            drawWave(context, points, width, height, sceneTime);
            frame = requestAnimationFrame(animate);
        };

        const stop = () => {
            if (frame !== undefined) cancelAnimationFrame(frame);
            frame = undefined;
            previousTime = undefined;
        };

        const refresh = () => {
            if (shouldAnimate()) {
                frame ??= requestAnimationFrame(animate);
            } else {
                stop();
                if (canDraw()) drawWave(context, points, width, height, sceneTime);
            }
        };

        const resize = new ResizeObserver(([entry]) => {
            width = entry.contentRect.width;
            height = entry.contentRect.height;
            const scale = Math.min(window.devicePixelRatio || 1, 1.5);
            canvas.width = Math.round(width * scale);
            canvas.height = Math.round(height * scale);
            context.setTransform(scale, 0, 0, scale, 0, 0);
            refresh();
        });
        const intersection = new IntersectionObserver(([entry]) => {
            inView = entry.isIntersecting;
            refresh();
        });
        resize.observe(canvas);
        intersection.observe(canvas);
        reducedMotion.addEventListener("change", refresh);
        document.addEventListener("visibilitychange", refresh);

        return () => {
            stop();
            resize.disconnect();
            intersection.disconnect();
            reducedMotion.removeEventListener("change", refresh);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, []);

    return <canvas ref={canvasRef} className="canvas-assistant-launchpad-wave" aria-hidden="true" />;
}
