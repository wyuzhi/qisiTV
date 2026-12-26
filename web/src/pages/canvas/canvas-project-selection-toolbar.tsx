import { useState, type RefObject } from "react";

import { CanvasVideoCompareDialog } from "@/components/canvas/canvas-video-compare-dialog";
import { CanvasSelectionToolbar } from "@/components/canvas/canvas-workspace-overlays";
import { FloatingDock } from "@/components/ui/aceternity/floating-dock";
import { canvasThemes } from "@/lib/canvas-theme";
import { comparisonSources } from "@/lib/canvas/canvas-video-comparison";
import { canvasDockStyle } from "@/lib/canvas/canvas-aceternity-style";
import { defaultToolbarPrefs, readToolbarPrefs, resolveToolbarEntries, type ToolContext, type ToolbarHandlers } from "@/lib/canvas/tool-registry";
import type { CanvasAlignmentMode } from "@/lib/canvas/canvas-layout";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import type { CanvasNodeData } from "@/types/canvas";

type CanvasProjectSelectionToolbarProps = {
    anchorRef: RefObject<HTMLDivElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    count: number;
    selectedNodeIds?: string[];
    selectedNodes?: CanvasNodeData[];
    selectedVideoCount: number;
    mergingVideos: boolean;
    onAlign: (mode: CanvasAlignmentMode) => void;
    onArrange: (mode: "row" | "column" | "grid" | "flow") => void;
    onCreateStoryboard: () => void;
    onCreateReferenceGroup: () => void;
    onPackToFolder?: () => void;
    onBatchConnect: () => void;
    onMergeVideos: () => void;
    onAskAssistant?: () => void;
    onSaveWorkflow?: () => void;
};

export function CanvasProjectSelectionToolbar({ anchorRef, containerRef, count, selectedNodeIds, selectedNodes, selectedVideoCount, mergingVideos, onAlign, onArrange, onCreateStoryboard, onCreateReferenceGroup, onPackToFolder, onBatchConnect, onMergeVideos, onAskAssistant, onSaveWorkflow }: CanvasProjectSelectionToolbarProps) {
    usePluginSlot("canvas.toolbar.selection");
    const theme = canvasThemes[useCanvasThemeStore((state) => state.theme)];

    const [compareOpen, setCompareOpen] = useState(false);
    const pair = count === 2 && selectedNodes?.length === 2 ? comparisonSources(selectedNodes) : [];
    const handlers = {
        onCompareVideos: pair.length === 2 ? () => setCompareOpen(true) : undefined,
        onAlign, onArrange, onCreateStoryboard, onCreateReferenceGroup, onPackToFolder, onBatchConnect, onMergeVideos, onAskAssistant, onSaveWorkflow,
    } as Partial<ToolbarHandlers> as ToolbarHandlers;

    const ctx: ToolContext = {
        selectedCount: count,
        selectedNodeTypes: new Set((selectedNodes ?? []).map((n) => n.type)),
        selectedNodeIds: selectedNodeIds ?? (selectedNodes ?? []).map((n) => n.id),
        selectedNodes: selectedNodes ?? [],
        selectedVideoCount,
        canvasTool: "move",
        workspaceMode: "professional",
        isProjectLinked: false,
        canUndo: false,
        canRedo: false,
        extractingVideoFrames: false,
        extractingAudio: false,
        trimmingVideo: false,
        mergingVideos,
        addPanelOpen: false,
        appearancePanelOpen: false,
        settingsPanelOpen: false,
        handlers,
    };

    const prefs = readToolbarPrefs("selection") ?? defaultToolbarPrefs("selection");
    const items = resolveToolbarEntries("selection", ctx, prefs);

    return (
        <>
            <CanvasSelectionToolbar anchorRef={anchorRef} containerRef={containerRef} count={count}>
                <FloatingDock items={items} size="compact" className="canvas-floating-dock" style={canvasDockStyle(theme)} ariaLabel="多选节点布局工具" />
            </CanvasSelectionToolbar>
            {compareOpen && pair.length === 2 && <CanvasVideoCompareDialog sources={pair} onClose={() => setCompareOpen(false)} />}
        </>
    );
}
