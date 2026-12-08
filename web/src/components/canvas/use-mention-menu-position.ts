import { useLayoutEffect, useState } from "react";
import { mentionMenuPosition } from "./canvas-mention-editable-dom";

export function useMentionMenuPosition(anchor: HTMLElement | null, cursorOffset: number, preferredWidth: number) {
    const [position, setPosition] = useState<ReturnType<typeof mentionMenuPosition> | null>(null);

    useLayoutEffect(() => {
        if (!anchor) return;
        let frame = 0;
        const measure = () => setPosition(mentionMenuPosition(anchor, cursorOffset, preferredWidth));
        const scheduleMeasure = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(measure);
        };

        // Measure the current caret before paint, including when a menu reopens.
        measure();
        const observer = new ResizeObserver(scheduleMeasure);
        observer.observe(anchor);
        window.addEventListener("resize", scheduleMeasure);
        window.addEventListener("scroll", scheduleMeasure, true);
        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            window.removeEventListener("resize", scheduleMeasure);
            window.removeEventListener("scroll", scheduleMeasure, true);
        };
    }, [anchor, cursorOffset, preferredWidth]);

    return position;
}
