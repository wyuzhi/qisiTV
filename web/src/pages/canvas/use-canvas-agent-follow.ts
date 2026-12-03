import { useCallback, useEffect, useRef, useState } from "react";

import { scopedLocalStorage } from "@/lib/user-scope";
import { subscribeCanvasAgentActivity, type CanvasAgentActivity } from "@/services/canvas-external-writes";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import {
    activityBadgeLabel,
    buildAgentCameraBeats,
    createAgentBeatSpotlight,
    formatAgentActivityText,
    type AgentCameraBeat,
    type AgentStageSpotlight,
} from "./canvas-agent-choreography";
import { highlightAssistantNodes } from "./canvas-assistant-highlight";

export { activityBadgeLabel, formatAgentActivityText };

const FOLLOW_STORAGE_KEY = "beeftv_canvas_agent_follow";
const ACTIVITY_IDLE_HIDE_MS = 6500;
const PENDING_ACTIVITY_MAX_AGE_MS = 4500;
const EDGE_SPOTLIGHT_LINGER_MS = 2600;
const EMPTY_EDGE_IDS = new Set<string>();

type PendingActivityState = {
    activity: CanvasAgentActivity;
    expiresAt: number;
    appliedMatchKey: string;
};

export function readStoredAgentFollow(): boolean {
    try {
        return scopedLocalStorage.getItem(FOLLOW_STORAGE_KEY) !== "0";
    } catch {
        return true;
    }
}

export function writeStoredAgentFollow(enabled: boolean): void {
    try {
        scopedLocalStorage.setItem(FOLLOW_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
        // 存储不可用时保持内存状态即可。
    }
}

function beatStepMs(beat: AgentCameraBeat): number {
    return beat.durationMs + Math.round(beat.dwellMs * 0.55);
}

function activityMatchState(
    activity: CanvasAgentActivity,
    nodes: readonly CanvasNodeData[],
    connections: readonly CanvasConnection[],
) {
    const focusIds = activity.focusNodeIds || [];
    const createdEdges = activity.createdEdgeIds || [];
    const nodeIds = focusIds.filter((id) => nodes.some((node) => node.id === id));
    const edgeIds = createdEdges.filter((id) => connections.some((conn) => conn.id === id));
    const complete = nodeIds.length === focusIds.length && edgeIds.length === createdEdges.length;
    const matchKey = `${nodeIds.join(",")}|${edgeIds.join(",")}`;
    return { nodeIds, edgeIds, complete, matchKey };
}

export type UseCanvasAgentFollowOptions = {
    projectId: string;
    projectLoaded: boolean;
    containerRef: { current: HTMLDivElement | null };
    nodes: CanvasNodeData[];
    nodesRef: { current: CanvasNodeData[] };
    connections: CanvasConnection[];
    assistantStreaming: boolean;
    followCanvasNodes: (
        nodeIds: readonly string[],
        options?: { force?: boolean; padding?: number; maxScale?: number; durationMs?: number; arc?: boolean; onComplete?: () => void },
    ) => boolean;
    cancelViewportTransition: () => void;
};

export function useCanvasAgentFollow({
    projectId,
    projectLoaded,
    containerRef,
    nodes,
    nodesRef,
    connections,
    assistantStreaming,
    followCanvasNodes,
    cancelViewportTransition,
}: UseCanvasAgentFollowOptions) {
    const [followEnabled, setFollowEnabled] = useState<boolean>(readStoredAgentFollow);
    const settingsLoaded = useWorkspaceSettingsStore((state) => state.loaded);
    const settingsRevision = useWorkspaceSettingsStore((state) => state.revision);
    const syncedSettingsRevisionRef = useRef(-1);
    const [pausedByUser, setPausedByUser] = useState(false);
    const [activeActivity, setActiveActivity] = useState<CanvasAgentActivity | null>(null);
    const [beatHudText, setBeatHudText] = useState("");
    const [activeEdgeIds, setActiveEdgeIds] = useState<Set<string>>(EMPTY_EDGE_IDS);
    const [stageSpotlight, setStageSpotlight] = useState<AgentStageSpotlight | null>(null);
    const [hudVisible, setHudVisible] = useState(false);

    const followEnabledRef = useRef(followEnabled);
    const pausedByUserRef = useRef(pausedByUser);
    const activeActivityRef = useRef<CanvasAgentActivity | null>(activeActivity);
    const hudVisibleRef = useRef(hudVisible);
    const assistantStreamingRef = useRef(assistantStreaming);
    const connectionsRef = useRef(connections);
    const pendingActivityRef = useRef<PendingActivityState | null>(null);
    const beatQueueRef = useRef<AgentCameraBeat[]>([]);
    const beatGenRef = useRef(0);
    const beatSeqRef = useRef(0);
    const beatTimerRef = useRef<number | null>(null);
    const edgeTimerRef = useRef<number | null>(null);
    const turnOverviewTimerRef = useRef<number | null>(null);
    const hideTimerRef = useRef<number | null>(null);
    const prevStreamingRef = useRef(assistantStreaming);
    const turnTouchedNodeIdsRef = useRef<Set<string>>(new Set());
    const lastBeatWasOverviewRef = useRef(false);

    followEnabledRef.current = followEnabled;
    pausedByUserRef.current = pausedByUser;
    activeActivityRef.current = activeActivity;
    hudVisibleRef.current = hudVisible;
    assistantStreamingRef.current = assistantStreaming;
    connectionsRef.current = connections;

    const clearHideTimer = useCallback(() => {
        if (hideTimerRef.current !== null) {
            window.clearTimeout(hideTimerRef.current);
            hideTimerRef.current = null;
        }
    }, []);

    const clearEdgeSpotlight = useCallback(() => {
        if (edgeTimerRef.current !== null) {
            window.clearTimeout(edgeTimerRef.current);
            edgeTimerRef.current = null;
        }
        setActiveEdgeIds((prev) => (prev.size === 0 ? prev : EMPTY_EDGE_IDS));
        setStageSpotlight((prev) => (prev === null ? prev : null));
    }, []);

    const clearChoreography = useCallback(() => {
        beatGenRef.current += 1;
        if (beatTimerRef.current !== null) {
            window.clearTimeout(beatTimerRef.current);
            beatTimerRef.current = null;
        }
        if (turnOverviewTimerRef.current !== null) {
            window.clearTimeout(turnOverviewTimerRef.current);
            turnOverviewTimerRef.current = null;
        }
        beatQueueRef.current = [];
        setBeatHudText("");
        clearEdgeSpotlight();
    }, [clearEdgeSpotlight]);

    const remainingQueueDurationMs = useCallback(() => {
        const queued = beatQueueRef.current.reduce((sum, b) => sum + beatStepMs(b), 0);
        const activeTail = beatTimerRef.current !== null ? 1500 : 0;
        return queued + activeTail;
    }, []);

    const scheduleIdleHide = useCallback(
        (extraDelayMs = 0) => {
            clearHideTimer();
            if (assistantStreamingRef.current) return;
            if (!activeActivityRef.current) {
                hudVisibleRef.current = false;
                pausedByUserRef.current = false;
                setHudVisible(false);
                setPausedByUser(false);
                return;
            }
            hideTimerRef.current = window.setTimeout(() => {
                hideTimerRef.current = null;
                if (!assistantStreamingRef.current) {
                    clearChoreography();
                    pendingActivityRef.current = null;
                    activeActivityRef.current = null;
                    hudVisibleRef.current = false;
                    pausedByUserRef.current = false;
                    setActiveActivity(null);
                    setHudVisible(false);
                    setPausedByUser(false);
                }
            }, ACTIVITY_IDLE_HIDE_MS + Math.max(0, extraDelayMs));
        },
        [clearChoreography, clearHideTimer],
    );

    const playNextBeat = useCallback(
        (expectedGen: number, forceCamera = false) => {
            if (beatGenRef.current !== expectedGen) return;
            const beat = beatQueueRef.current.shift();
            if (!beat) {
                beatTimerRef.current = null;
                if (edgeTimerRef.current !== null) window.clearTimeout(edgeTimerRef.current);
                edgeTimerRef.current = window.setTimeout(() => {
                    edgeTimerRef.current = null;
                    setActiveEdgeIds((prev) => (prev.size === 0 ? prev : EMPTY_EDGE_IDS));
                    setStageSpotlight((prev) => (prev === null ? prev : null));
                }, EDGE_SPOTLIGHT_LINGER_MS);
                return;
            }

            const currentNodes = nodesRef.current;
            const availableIds = beat.nodeIds.filter((id) => currentNodes.some((node) => node.id === id));
            if (availableIds.length === 0) {
                playNextBeat(expectedGen, forceCamera);
                return;
            }

            lastBeatWasOverviewRef.current = Boolean(beat.overview);
            setBeatHudText(beat.hudText);
            if (edgeTimerRef.current !== null) {
                window.clearTimeout(edgeTimerRef.current);
                edgeTimerRef.current = null;
            }
            setActiveEdgeIds(beat.edgeIds.length > 0 ? new Set(beat.edgeIds) : EMPTY_EDGE_IDS);

            const currentBeatSeq = ++beatSeqRef.current;
            const hiddenTab = typeof document !== "undefined" && document.visibilityState === "hidden";
            const shouldMoveCamera = forceCamera || (followEnabledRef.current && !pausedByUserRef.current && !hiddenTab);
            const nextSpotlight = shouldMoveCamera
                ? createAgentBeatSpotlight(
                      { ...beat, nodeIds: availableIds },
                      `beat-${expectedGen}-${currentBeatSeq}`,
                  )
                : null;
            setStageSpotlight(nextSpotlight);

            const stepHoldMs = beatStepMs(beat);
            const highlightDurationMs = Math.max(2400, stepHoldMs + 1400);
            const applyHighlight = (withPopIn: boolean, onlyIfNotLive = false) => {
                highlightAssistantNodes(containerRef.current, availableIds, {
                    label: beat.badge,
                    live: true,
                    popIn: withPopIn,
                    onlyIfNotLive,
                    durationMs: highlightDurationMs,
                });
            };
            // 先立即尝试点亮已在屏节点；若镜头需要跨区飞跃，落位 commit 挂载新卡片后仅对未亮节点补亮，避免在屏卡片二次闪烁。
            applyHighlight(Boolean(beat.popIn), false);

            if (shouldMoveCamera) {
                followCanvasNodes(availableIds, {
                    force: forceCamera || beat.forceCamera,
                    padding: beat.padding,
                    maxScale: beat.maxScale,
                    durationMs: beat.durationMs,
                    arc: beat.arc,
                    onComplete: () => {
                        if (beatGenRef.current !== expectedGen || beatSeqRef.current !== currentBeatSeq) return;
                        window.requestAnimationFrame(() => {
                            if (beatGenRef.current !== expectedGen || beatSeqRef.current !== currentBeatSeq) return;
                            applyHighlight(Boolean(beat.popIn), true);
                        });
                    },
                });
            }

            if (beatQueueRef.current.length > 0) {
                beatTimerRef.current = window.setTimeout(() => {
                    beatTimerRef.current = null;
                    if (beatGenRef.current !== expectedGen) return;
                    if (!followEnabledRef.current || pausedByUserRef.current) {
                        beatQueueRef.current = [];
                        clearEdgeSpotlight();
                        return;
                    }
                    playNextBeat(expectedGen, false);
                }, stepHoldMs);
            } else {
                beatTimerRef.current = null;
                edgeTimerRef.current = window.setTimeout(() => {
                    edgeTimerRef.current = null;
                    setActiveEdgeIds((prev) => (prev.size === 0 ? prev : EMPTY_EDGE_IDS));
                    setStageSpotlight((prev) => (prev === null ? prev : null));
                }, EDGE_SPOTLIGHT_LINGER_MS);
            }
        },
        [clearEdgeSpotlight, containerRef, followCanvasNodes, nodesRef],
    );

    const applySpotlightAndCamera = useCallback(
        (activity: CanvasAgentActivity, options?: { forceCamera?: boolean }) => {
            clearChoreography();
            const currentNodes = nodesRef.current;
            const currentConnections = connectionsRef.current;
            const match = activityMatchState(activity, currentNodes, currentConnections);
            if ((activity.focusNodeIds?.length || 0) === 0) {
                return { complete: true, matchKey: match.matchKey };
            }
            if (match.nodeIds.length === 0) {
                return { complete: false, matchKey: match.matchKey };
            }

            for (const id of match.nodeIds) {
                turnTouchedNodeIdsRef.current.add(id);
            }

            const beats = buildAgentCameraBeats(activity, currentNodes, currentConnections);
            if (beats.length === 0) {
                return { complete: false, matchKey: match.matchKey };
            }

            // 跟随关闭或用户临时暂停时，只做当前节点点亮，不跑多拍自动镜头巡演。
            const hiddenTab = typeof document !== "undefined" && document.visibilityState === "hidden";
            const allowChoreography = options?.forceCamera || (followEnabledRef.current && !pausedByUserRef.current && !hiddenTab);
            if (!allowChoreography && beats.length > 1) {
                beatQueueRef.current = [beats[beats.length - 1]];
            } else {
                beatQueueRef.current = beats;
            }

            const gen = beatGenRef.current;
            const extraHideMs = beatQueueRef.current.reduce((sum, b) => sum + beatStepMs(b), 0);
            scheduleIdleHide(extraHideMs);
            playNextBeat(gen, Boolean(options?.forceCamera));
            return { complete: match.complete, matchKey: match.matchKey };
        },
        [clearChoreography, nodesRef, playNextBeat, scheduleIdleHide],
    );

    // 切换画布时重置瞬态活动，保留用户的跟随偏好。
    useEffect(() => {
        clearHideTimer();
        clearChoreography();
        pendingActivityRef.current = null;
        turnTouchedNodeIdsRef.current.clear();
        lastBeatWasOverviewRef.current = false;
        activeActivityRef.current = null;
        hudVisibleRef.current = false;
        pausedByUserRef.current = false;
        setActiveActivity(null);
        setHudVisible(false);
        setPausedByUser(false);
    }, [clearChoreography, clearHideTimer, projectId]);

    // 新回合开始时自动解除上次手工拖动画布带来的临时暂停；回合结束时若操作了多节点且未全景过，轻柔拉远总览。
    useEffect(() => {
        const wasStreaming = prevStreamingRef.current;
        prevStreamingRef.current = assistantStreaming;
        if (assistantStreaming && !wasStreaming) {
            clearHideTimer();
            clearChoreography();
            pendingActivityRef.current = null;
            turnTouchedNodeIdsRef.current.clear();
            lastBeatWasOverviewRef.current = false;
            activeActivityRef.current = null;
            pausedByUserRef.current = false;
            hudVisibleRef.current = true;
            setActiveActivity(null);
            setPausedByUser(false);
            setHudVisible(true);
        } else if (!assistantStreaming && wasStreaming) {
            const touchedIds = [...turnTouchedNodeIdsRef.current].filter((id) =>
                nodesRef.current.some((node) => node.id === id),
            );
            const hiddenTab = typeof document !== "undefined" && document.visibilityState === "hidden";
            let overviewExtraMs = 0;
            if (
                touchedIds.length >= 3 &&
                !lastBeatWasOverviewRef.current &&
                beatQueueRef.current.length === 0 &&
                beatTimerRef.current === null &&
                followEnabledRef.current &&
                !pausedByUserRef.current &&
                !hiddenTab
            ) {
                overviewExtraMs = 1400;
                turnOverviewTimerRef.current = window.setTimeout(() => {
                    turnOverviewTimerRef.current = null;
                    if (!followEnabledRef.current || pausedByUserRef.current || assistantStreamingRef.current) return;
                    clearEdgeSpotlight();
                    lastBeatWasOverviewRef.current = true;
                    followCanvasNodes(touchedIds, {
                        force: true,
                        padding: 108,
                        maxScale: 0.74,
                        durationMs: 780,
                        arc: true,
                    });
                }, 460);
            }
            scheduleIdleHide(remainingQueueDurationMs() + overviewExtraMs);
        }
    }, [assistantStreaming, clearChoreography, clearEdgeSpotlight, clearHideTimer, followCanvasNodes, nodesRef, remainingQueueDurationMs, scheduleIdleHide]);

    // 订阅当前画布的实时 Agent 活动流（同时覆盖内置助手与外部 MCP Agent）。
    useEffect(() => {
        if (!projectId) return;
        return subscribeCanvasAgentActivity(projectId, (activity) => {
            activeActivityRef.current = activity;
            hudVisibleRef.current = true;
            setActiveActivity(activity);
            setHudVisible(true);
            scheduleIdleHide();
            const outcome = applySpotlightAndCamera(activity);
            if (!outcome.complete && ((activity.focusNodeIds?.length || 0) > 0 || (activity.createdEdgeIds?.length || 0) > 0)) {
                pendingActivityRef.current = {
                    activity,
                    expiresAt: Date.now() + PENDING_ACTIVITY_MAX_AGE_MS,
                    appliedMatchKey: outcome.matchKey,
                };
            } else {
                pendingActivityRef.current = null;
            }
        });
    }, [applySpotlightAndCamera, projectId, scheduleIdleHide]);

    // 新建节点或新连线在 SSE 之后由画布刷新挂上：仅在缺失目标真正补齐/增加时才触发一次，不因无关重渲重启巡演。
    useEffect(() => {
        const pending = pendingActivityRef.current;
        if (!pending) return;
        if (Date.now() > pending.expiresAt) {
            pendingActivityRef.current = null;
            return;
        }
        const match = activityMatchState(pending.activity, nodes, connections);
        if (match.matchKey === pending.appliedMatchKey) return;
        const outcome = applySpotlightAndCamera(pending.activity);
        if (outcome.complete) {
            pendingActivityRef.current = null;
        } else {
            pending.appliedMatchKey = outcome.matchKey;
        }
    }, [applySpotlightAndCamera, connections, nodes]);

    // 用户一旦自己在画布上拖拽或滚轮缩放，立刻停止巡演与镜头飞行，绝不抢鼠标。
    useEffect(() => {
        if (!projectLoaded) return;
        const container = containerRef.current;
        if (!container) return;
        const yieldToUser = (event: Event) => {
            if (!followEnabledRef.current || pausedByUserRef.current) return;
            if (!assistantStreamingRef.current && !hudVisibleRef.current) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(".canvas-agent-follow-hud")) return;
            pendingActivityRef.current = null;
            clearChoreography();
            cancelViewportTransition();
            pausedByUserRef.current = true;
            setPausedByUser(true);
        };
        container.addEventListener("pointerdown", yieldToUser, { passive: true, capture: true });
        container.addEventListener("wheel", yieldToUser, { passive: true, capture: true });
        return () => {
            container.removeEventListener("pointerdown", yieldToUser, true);
            container.removeEventListener("wheel", yieldToUser, true);
        };
    }, [cancelViewportTransition, clearChoreography, containerRef, projectId, projectLoaded]);

    useEffect(
        () => () => {
            clearHideTimer();
            clearChoreography();
        },
        [clearChoreography, clearHideTimer],
    );

    useEffect(() => {
        if (!settingsLoaded || syncedSettingsRevisionRef.current === settingsRevision) return;
        syncedSettingsRevisionRef.current = settingsRevision;
        const next = useWorkspaceSettingsStore.getState().preferences.canvasAgentFollow;
        if (followEnabledRef.current === next) return;
        followEnabledRef.current = next;
        setFollowEnabled(next);
        pausedByUserRef.current = false;
        setPausedByUser(false);
        if (!next) {
            pendingActivityRef.current = null;
            clearChoreography();
            cancelViewportTransition();
        }
    }, [cancelViewportTransition, clearChoreography, settingsLoaded, settingsRevision]);

    const jumpToActive = useCallback(() => {
        pausedByUserRef.current = false;
        setPausedByUser(false);
        const current = activeActivityRef.current;
        if (!current) return;
        applySpotlightAndCamera(current, { forceCamera: true });
    }, [applySpotlightAndCamera]);

    const toggleFollow = useCallback(() => {
        if (followEnabledRef.current && pausedByUserRef.current) {
            pausedByUserRef.current = false;
            setPausedByUser(false);
            if (activeActivityRef.current) {
                applySpotlightAndCamera(activeActivityRef.current, { forceCamera: true });
            }
            return;
        }
        const next = !followEnabledRef.current;
        followEnabledRef.current = next;
        setFollowEnabled(next);
        writeStoredAgentFollow(next);
        void useWorkspaceSettingsStore.getState().updateSettings({ canvasAgentFollow: next }).then((saved) => {
            if (!saved) {
                const restored = useWorkspaceSettingsStore.getState().preferences.canvasAgentFollow;
                followEnabledRef.current = restored;
                setFollowEnabled(restored);
            }
        });
        pausedByUserRef.current = false;
        setPausedByUser(false);
        if (next && activeActivityRef.current) {
            applySpotlightAndCamera(activeActivityRef.current, { forceCamera: true });
        } else if (!next) {
            pendingActivityRef.current = null;
            clearChoreography();
            cancelViewportTransition();
        }
    }, [applySpotlightAndCamera, cancelViewportTransition, clearChoreography]);

    const statusText = beatHudText
        || (activeActivity
            ? formatAgentActivityText(activeActivity, nodes)
            : assistantStreaming
              ? "创作助手正在查看画布…"
              : "");

    const hasTargetNodes = Boolean(
        activeActivity?.focusNodeIds?.some((id) => nodes.some((node) => node.id === id)),
    );

    return {
        visible: hudVisible && Boolean(statusText),
        working: assistantStreaming || (hudVisible && activeActivity?.callerKind === "external"),
        followEnabled,
        pausedByUser,
        statusText,
        activeEdgeIds,
        stageSpotlight,
        hasTargetNodes,
        jumpToActive,
        toggleFollow,
    };
}
