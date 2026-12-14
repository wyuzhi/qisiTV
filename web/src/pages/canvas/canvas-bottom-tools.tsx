import type { ReactNode } from "react";
import "./canvas-bottom-tools.css";

export function CanvasBottomTools({ auxiliary, primary }: { auxiliary?: ReactNode; primary?: ReactNode }) {
    if (!auxiliary && !primary) return null;
    return (
        <div className="canvas-bottom-tools">
            {auxiliary}
            {primary}
        </div>
    );
}
