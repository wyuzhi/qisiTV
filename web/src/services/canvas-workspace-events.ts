import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

// Editor, task recovery and browser MCP writes must all share one refresh channel.
const listeners = new Set<(project: CanvasProject, previous: CanvasProject | undefined) => void>();

export function subscribeCanvasRefresh(listener: (project: CanvasProject, previous: CanvasProject | undefined) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function notifyCanvasRefresh(project: CanvasProject, previous: CanvasProject | undefined) {
    for (const listener of listeners) listener(project, previous);
}
