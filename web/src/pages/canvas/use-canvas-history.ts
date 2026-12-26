import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

import { equalSerializedValue } from "@/lib/canvas/canvas-node-metadata-contract";
import { sameNodeSemanticData } from "@/lib/canvas/canvas-project-domain";
import type { CanvasAppearance } from "@/lib/canvas/canvas-appearance";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData } from "@/types/canvas";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";

export type CanvasHistorySnapshot = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    canvasAppearance: CanvasAppearance;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type EntityChange<T> = {
    id: string;
    before?: T;
    after?: T;
};

type EntityPatch<T> = {
    changes: EntityChange<T>[];
    beforeOrder?: string[];
    afterOrder?: string[];
};

type ValuePatch<T> = {
    before: T;
    after: T;
};

type CanvasHistoryPatch = {
    nodes?: EntityPatch<CanvasNodeData>;
    connections?: EntityPatch<CanvasConnection>;
    chatSessions?: EntityPatch<CanvasAssistantSession>;
    activeChatId?: ValuePatch<string | null>;
    canvasAppearance?: ValuePatch<CanvasAppearance>;
    backgroundMode?: ValuePatch<CanvasBackgroundMode>;
    showImageInfo?: ValuePatch<boolean>;
};

type UseCanvasHistoryOptions = CanvasHistorySnapshot & {
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    projectLoaded: boolean;
    nodesRef?: { current: CanvasNodeData[] };
    connectionsRef?: { current: CanvasConnection[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setChatSessions: Dispatch<SetStateAction<CanvasAssistantSession[]>>;
    setActiveChatId: Dispatch<SetStateAction<string | null>>;
    applyCanvasAppearance: (appearance: CanvasAppearance) => void;
    setBackgroundMode: Dispatch<SetStateAction<CanvasBackgroundMode>>;
    setShowImageInfo: Dispatch<SetStateAction<boolean>>;
};

export function useCanvasHistory({
    pageUi,
    projectId,
    projectLoaded,
    nodes,
    connections,
    nodesRef,
    connectionsRef,
    chatSessions,
    activeChatId,
    canvasAppearance,
    backgroundMode,
    showImageInfo,
    setNodes,
    setConnections,
    setChatSessions,
    setActiveChatId,
    applyCanvasAppearance,
    setBackgroundMode,
    setShowImageInfo,
}: UseCanvasHistoryOptions) {
    const historyRef = useRef<{ past: CanvasHistoryPatch[]; future: CanvasHistoryPatch[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistorySnapshot | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    // Pending imports stay visible and save normally, but their intermediate
    // placeholders must not become individual undo steps.
    const pendingImports = useRef(new Set<string>());
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });

    const createHistorySnapshot = useCallback(
        (): CanvasHistorySnapshot => ({ nodes, connections, chatSessions, activeChatId, canvasAppearance, backgroundMode, showImageInfo }),
        [activeChatId, backgroundMode, canvasAppearance, chatSessions, connections, nodes, showImageInfo],
    );

    const clearCommitTimer = useCallback(() => {
        if (!historyCommitTimerRef.current) return;
        clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = null;
    }, []);

    const commitSnapshot = useCallback((current: CanvasHistorySnapshot) => {
        const last = lastHistoryRef.current;
        if (!last) return;
        const patch = createCanvasHistoryPatch(last, current);
        lastHistoryRef.current = current;
        if (!patch) return;
        historyRef.current.past = [...historyRef.current.past.slice(-49), patch];
        historyRef.current.future = [];
        setHistoryState({ canUndo: true, canRedo: false });
    }, []);

    const beginFileBatch = useCallback(() => {
        const pending = pendingImports.current;
        const batch = new Set<string>();
        return {
            track(id: string) {
                batch.add(id);
                pending.add(id);
            },
            finish(live?: Pick<CanvasHistorySnapshot, "nodes" | "connections">) {
                const last = lastHistoryRef.current;
                if (pending !== pendingImports.current || !live || !last || historyPausedRef.current) {
                    batch.forEach(id => pending.delete(id));
                    return;
                }
                clearCommitTimer();
                // Keep unrelated edits and concurrent imports out of this patch.
                const before = withoutPendingImports({ ...last, ...live }, pending);
                batch.forEach(id => pending.delete(id));
                commitSnapshot(before);
                commitSnapshot(withoutPendingImports({ ...last, ...live }, pending));
            },
        };
    }, [clearCommitTimer, commitSnapshot]);

    const resetHistory = useCallback((snapshot: CanvasHistorySnapshot) => {
        clearCommitTimer();
        if (applyTimerRef.current) {
            clearTimeout(applyTimerRef.current);
            applyTimerRef.current = null;
        }
        historyRef.current = { past: [], future: [] };
        lastHistoryRef.current = snapshot;
        applyingHistoryRef.current = false;
        historyPausedRef.current = false;
        pendingImports.current = new Set();
        setHistoryState({ canUndo: false, canRedo: false });
    }, [clearCommitTimer]);

    const applyHistorySnapshot = useCallback((snapshot: CanvasHistorySnapshot) => {
        clearCommitTimer();
        applyingHistoryRef.current = true;
        lastHistoryRef.current = snapshot;
        const pending = new Set(pendingImports.current);
        if (pending.size) {
            const restored = new Set(snapshot.nodes.map(node => node.id));
            const liveNodes = nodesRef?.current ?? nodes;
            const liveConnections = connectionsRef?.current ?? connections;
            const nextNodes = [
                ...snapshot.nodes,
                ...liveNodes.filter(node => pending.has(node.id)),
            ];
            const nextConnections = [
                ...snapshot.connections,
                ...liveConnections.filter(({ fromNodeId, toNodeId }) =>
                    (pending.has(fromNodeId) || pending.has(toNodeId))
                    && (pending.has(fromNodeId) || restored.has(fromNodeId))
                    && (pending.has(toNodeId) || restored.has(toNodeId)),
                ),
            ];
            if (nodesRef) nodesRef.current = nextNodes;
            if (connectionsRef) connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
        } else {
            if (nodesRef) nodesRef.current = snapshot.nodes;
            if (connectionsRef) connectionsRef.current = snapshot.connections;
            setNodes(snapshot.nodes);
            setConnections(snapshot.connections);
        }
        setChatSessions(snapshot.chatSessions);
        setActiveChatId(snapshot.activeChatId);
        applyCanvasAppearance(snapshot.canvasAppearance);
        setBackgroundMode(snapshot.backgroundMode);
        setShowImageInfo(snapshot.showImageInfo);
        pageUi.getState().setSelectedNodeIds(new Set());
        pageUi.getState().setSelectedConnectionId(null);
        pageUi.getState().setContextMenu(null);
        if (applyTimerRef.current) clearTimeout(applyTimerRef.current);
        applyTimerRef.current = setTimeout(() => {
            applyingHistoryRef.current = false;
            applyTimerRef.current = null;
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        });
    }, [pageUi, projectId, applyCanvasAppearance, clearCommitTimer, connections, connectionsRef, nodes, nodesRef, setActiveChatId, setBackgroundMode, setChatSessions, setConnections, setNodes, setShowImageInfo]);

    /**
     * 外部写入（内置助手回合、CLI/MCP 操作）投影到编辑器时，把结果当成新的历史基线。
     *
     * 三件事必须一起做，否则用户按 Ctrl+Z 会倒退外部刚写入的内容：
     * 1. 仍在防抖窗口内的本地编辑先按原样落成历史（只用合并前的编辑器状态，
     *    绝不把外部内容算成用户这次编辑）；
     * 2. 基线推进到合并后的快照；
     * 3. 用既有的 applyingHistoryRef 机制跳过这次由外部内容引起的状态变化，
     *    否则防抖提交会把「外部变化」再记成一条可撤销的用户编辑。
     */
    const adoptExternalSnapshot = useCallback((overrides: Pick<CanvasHistorySnapshot, "nodes" | "connections">) => {
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
            const last = lastHistoryRef.current;
            if (last) {
                const pendingPatch = createCanvasHistoryPatch(last, withoutPendingImports(createHistorySnapshot(), pendingImports.current));
                if (pendingPatch) historyRef.current.past = [...historyRef.current.past.slice(-49), pendingPatch];
            }
        }
        applyingHistoryRef.current = true;
        if (applyTimerRef.current) clearTimeout(applyTimerRef.current);
        applyTimerRef.current = setTimeout(() => {
            applyingHistoryRef.current = false;
            applyTimerRef.current = null;
        }, 300);
        lastHistoryRef.current = withoutPendingImports({ ...createHistorySnapshot(), ...overrides }, pendingImports.current);
        historyRef.current.future = [];
        setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: false });
    }, [createHistorySnapshot]);

    const flushPendingEdits = useCallback(() => {
        if (!historyCommitTimerRef.current || applyingHistoryRef.current || historyPausedRef.current) return;
        clearCommitTimer();
        commitSnapshot(withoutPendingImports(createHistorySnapshot(), pendingImports.current));
    }, [clearCommitTimer, commitSnapshot, createHistorySnapshot]);

    const undoCanvas = useCallback(() => {
        flushPendingEdits();
        const patch = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!patch || !current) return;
        historyRef.current.future.push(patch);
        applyHistorySnapshot(applyCanvasHistoryPatch(current, patch, "before"));
    }, [applyHistorySnapshot, flushPendingEdits]);

    const redoCanvas = useCallback(() => {
        flushPendingEdits();
        const patch = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!patch || !current) return;
        historyRef.current.past.push(patch);
        applyHistorySnapshot(applyCanvasHistoryPatch(current, patch, "after"));
    }, [applyHistorySnapshot, flushPendingEdits]);

    const getHistoryCleanupContext = useCallback(() => ({ history: historyRef.current, lastHistory: lastHistoryRef.current }), []);

    useEffect(() => {
        if (!projectLoaded || applyingHistoryRef.current || historyPausedRef.current) return;
        const next = createHistorySnapshot();
        const previous = lastHistoryRef.current;
        if (!previous || snapshotsShareReferences(previous, next)) return;

        clearCommitTimer();
        historyCommitTimerRef.current = setTimeout(() => {
            historyCommitTimerRef.current = null;
            commitSnapshot(withoutPendingImports(createHistorySnapshot(), pendingImports.current));
        }, 180);

        return clearCommitTimer;
    }, [clearCommitTimer, commitSnapshot, createHistorySnapshot, projectLoaded]);

    useEffect(() => () => {
        clearCommitTimer();
        if (applyTimerRef.current) clearTimeout(applyTimerRef.current);
    }, [clearCommitTimer]);

    return { adoptExternalSnapshot, beginFileBatch, getHistoryCleanupContext, historyPausedRef, historyState, redoCanvas, resetHistory, undoCanvas };
}

export type BeginFileBatch = ReturnType<typeof useCanvasHistory>["beginFileBatch"];

function withoutPendingImports(snapshot: CanvasHistorySnapshot, pending: Set<string>): CanvasHistorySnapshot {
    if (!pending.size) return snapshot;
    return {
        ...snapshot,
        nodes: snapshot.nodes.filter(node => !pending.has(node.id)),
        connections: snapshot.connections.filter(link => !pending.has(link.fromNodeId) && !pending.has(link.toNodeId)),
    };
}

function snapshotsShareReferences(before: CanvasHistorySnapshot, after: CanvasHistorySnapshot) {
    return before.nodes === after.nodes
        && before.connections === after.connections
        && before.chatSessions === after.chatSessions
        && before.activeChatId === after.activeChatId
        && equalSerializedValue(before.canvasAppearance, after.canvasAppearance)
        && before.backgroundMode === after.backgroundMode
        && before.showImageInfo === after.showImageInfo;
}

export function createCanvasHistoryPatch(before: CanvasHistorySnapshot, after: CanvasHistorySnapshot): CanvasHistoryPatch | null {
    const patch: CanvasHistoryPatch = {};
    // 上传结束与 React 提交可能分两次写入，后一次只补时间戳。轮询遥测也不应占用撤销步骤。
    patch.nodes = createEntityPatch(before.nodes, after.nodes, (left, right) =>
        left.position.x === right.position.x && left.position.y === right.position.y && sameNodeSemanticData(left, right),
    );
    patch.connections = createEntityPatch(before.connections, after.connections);
    patch.chatSessions = createEntityPatch(before.chatSessions, after.chatSessions);
    if (before.activeChatId !== after.activeChatId) patch.activeChatId = { before: before.activeChatId, after: after.activeChatId };
    if (!equalSerializedValue(before.canvasAppearance, after.canvasAppearance)) patch.canvasAppearance = { before: before.canvasAppearance, after: after.canvasAppearance };
    if (before.backgroundMode !== after.backgroundMode) patch.backgroundMode = { before: before.backgroundMode, after: after.backgroundMode };
    if (before.showImageInfo !== after.showImageInfo) patch.showImageInfo = { before: before.showImageInfo, after: after.showImageInfo };
    return Object.values(patch).some(Boolean) ? patch : null;
}

function createEntityPatch<T extends { id: string }>(before: T[], after: T[], same?: (a: T, b: T) => boolean): EntityPatch<T> | undefined {
    const beforeById = new Map(before.map((item) => [item.id, item]));
    const afterById = new Map(after.map((item) => [item.id, item]));
    const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
    const changes: EntityChange<T>[] = [];
    ids.forEach((id) => {
        const beforeItem = beforeById.get(id);
        const afterItem = afterById.get(id);
        if (beforeItem === afterItem || (beforeItem && afterItem && same?.(beforeItem, afterItem))) return;
        changes.push({ id, before: beforeItem, after: afterItem });
    });

    const beforeOrder = before.map((item) => item.id);
    const afterOrder = after.map((item) => item.id);
    const orderChanged = beforeOrder.length !== afterOrder.length || beforeOrder.some((id, index) => id !== afterOrder[index]);
    if (!changes.length && !orderChanged) return undefined;
    return {
        changes,
        beforeOrder: orderChanged ? beforeOrder : undefined,
        afterOrder: orderChanged ? afterOrder : undefined,
    };
}

function applyCanvasHistoryPatch(snapshot: CanvasHistorySnapshot, patch: CanvasHistoryPatch, side: "before" | "after"): CanvasHistorySnapshot {
    return {
        nodes: patch.nodes ? applyEntityPatch(snapshot.nodes, patch.nodes, side) : snapshot.nodes,
        connections: patch.connections ? applyEntityPatch(snapshot.connections, patch.connections, side) : snapshot.connections,
        chatSessions: patch.chatSessions ? applyEntityPatch(snapshot.chatSessions, patch.chatSessions, side) : snapshot.chatSessions,
        activeChatId: patch.activeChatId ? patch.activeChatId[side] : snapshot.activeChatId,
        canvasAppearance: patch.canvasAppearance ? patch.canvasAppearance[side] : snapshot.canvasAppearance,
        backgroundMode: patch.backgroundMode ? patch.backgroundMode[side] : snapshot.backgroundMode,
        showImageInfo: patch.showImageInfo ? patch.showImageInfo[side] : snapshot.showImageInfo,
    };
}

function applyEntityPatch<T extends { id: string }>(current: T[], patch: EntityPatch<T>, side: "before" | "after") {
    const byId = new Map(current.map((item) => [item.id, item]));
    patch.changes.forEach((change) => {
        const value = change[side];
        if (value) byId.set(change.id, value);
        else byId.delete(change.id);
    });

    // 成员增删时按补丁记录恢复精确顺序；仅内容变化时保留当前顺序，避免无意义数组抖动。
    const order = side === "before" ? patch.beforeOrder : patch.afterOrder;
    if (!order) return current.map((item) => byId.get(item.id)).filter((item): item is T => Boolean(item));
    return order.map((id) => byId.get(id)).filter((item): item is T => Boolean(item));
}
