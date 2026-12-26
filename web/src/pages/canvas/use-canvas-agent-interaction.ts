import { useLayoutEffect } from "react";
import type { ViewportTransform } from "@/types/canvas";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { setBrowserAgentInteraction } from "@/services/browser-agent-connection";

/** Publish only this editor's live selection. Never infer it from the last project opened. */
export function useCanvasAgentInteraction(
    canvasId: string, ready: boolean, selectedNodeIds: ReadonlySet<string>, viewport: ViewportTransform, title?: string,
) {
    useLayoutEffect(() => {
        if (!isBrowserWorkspace() || !canvasId || !ready) return;
        return () => setBrowserAgentInteraction({ canvasId: null, selectedNodeIds: [] });
    }, [canvasId, ready]);

    useLayoutEffect(() => {
        if (!isBrowserWorkspace() || !canvasId || !ready) return;
        setBrowserAgentInteraction({ canvasId, selectedNodeIds: [...selectedNodeIds], viewport }, title);
    }, [canvasId, ready, selectedNodeIds, viewport, title]);
}
