import { useCallback, useEffect, useRef, type MutableRefObject } from "react";

import { interpolateViewport, interpolateViewportFlyTo, type CanvasViewportSize } from "@/lib/canvas/canvas-viewport";
import type { ViewportTransform } from "@/types/canvas";

export type ViewportTransitionOptions = {
    durationMs?: number;
    arc?: boolean;
    viewportSize?: CanvasViewportSize;
    onComplete?: () => void;
};

export function useCanvasViewportTransition(viewportRef: MutableRefObject<ViewportTransform>, onPreview: (viewport: ViewportTransform) => void, onCommit: (viewport: ViewportTransform) => void) {
    const frameRef = useRef<number | null>(null);

    const cancel = useCallback((): boolean => {
        if (frameRef.current === null) return false;
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
        return true;
    }, []);

    useEffect(() => () => {
        cancel();
    }, [cancel]);

    const transitionTo = useCallback(
        (target: ViewportTransform, options?: ViewportTransitionOptions) => {
            cancel();
            const from = viewportRef.current;
            const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            if (reducedMotion) {
                onPreview(target);
                onCommit(target);
                options?.onComplete?.();
                return;
            }

            const startedAt = performance.now();
            const duration = Math.max(120, options?.durationMs ?? 220);
            const useFlyTo = Boolean(options?.viewportSize && (options.arc || options.durationMs));
            // 新导航指令会取消上一段动画，避免快捷键、滚轮和双击争夺视口。
            const step = (now: number) => {
                const progress = (now - startedAt) / duration;
                const next = useFlyTo && options?.viewportSize
                    ? interpolateViewportFlyTo(from, target, progress, options.viewportSize, { arc: options.arc })
                    : interpolateViewport(from, target, progress);
                onPreview(next);
                if (now - startedAt >= duration) {
                    frameRef.current = null;
                    onPreview(target);
                    onCommit(target);
                    options?.onComplete?.();
                    return;
                }
                frameRef.current = requestAnimationFrame(step);
            };
            frameRef.current = requestAnimationFrame(step);
        },
        [cancel, onCommit, onPreview, viewportRef],
    );

    return { cancelViewportTransition: cancel, transitionViewportTo: transitionTo };
}
