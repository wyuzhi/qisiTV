/**
 * 助手正在查看或刚改过的节点在画布上点亮并附带简短动作标签。
 *
 * 画布刚拉到新内容时节点可能还没挂上，所以分几次尝试；找不到就安静放过，
 * 这只是定位提示，不该影响画布本身。
 */
const HIGHLIGHT_CLASS = "canvas-assistant-touched";
const HIGHLIGHT_LIVE_CLASS = "canvas-assistant-live";
const HIGHLIGHT_POP_CLASS = "canvas-assistant-pop";
const SPOTLIGHT_CONTAINER_ATTR = "agentSpotlight";
const SPOTLIGHT_FOCUS_ATTR = "agentSpotlightFocus";
const RETRY_DELAYS = [0, 180, 520];
const clearTimers = new WeakMap<HTMLElement, number>();
const elementTokens = new WeakMap<HTMLElement, number>();
const pendingNodeRetries = new Map<string, { token: number; live: boolean; timers: number[] }>();
let nextHighlightToken = 0;

export type HighlightAssistantNodesOptions = {
    durationMs?: number;
    label?: string;
    live?: boolean;
    /** 新建节点登场时播放一次柔和弹性入场动效（遵循 prefers-reduced-motion）。 */
    popIn?: boolean;
    /** 已有实时活动脉冲或待执行的实时高亮时保持不降级，用于兜底刷新回调。 */
    preserveLive?: boolean;
    /** 仅对尚未挂上实时高亮的节点补亮（用于飞跃落位后补齐新挂载的虚拟化卡片，避免在屏卡片二次闪烁）。 */
    onlyIfNotLive?: boolean;
};

function cancelPendingRetries(id: string) {
    const existing = pendingNodeRetries.get(id);
    if (!existing) return;
    for (const timer of existing.timers) {
        window.clearTimeout(timer);
    }
    pendingNodeRetries.delete(id);
}

export function highlightAssistantNodes(
    container: HTMLElement | null,
    nodeIds: readonly string[],
    durationOrOptions: number | HighlightAssistantNodesOptions = 3000,
) {
    if (!container || !nodeIds.length || typeof window === "undefined") return;
    const options: HighlightAssistantNodesOptions =
        typeof durationOrOptions === "number" ? { durationMs: durationOrOptions } : durationOrOptions;
    const durationMs = options.durationMs ?? 3000;
    const badgeLabel = options.label?.trim() || "助手";
    const isLive = Boolean(options.live);
    const shouldPopIn = Boolean(options.popIn);
    const preserveLive = Boolean(options.preserveLive) && !isLive;
    const onlyIfNotLive = Boolean(options.onlyIfNotLive);
    const token = ++nextHighlightToken;

    const scheduledIds: string[] = [];
    for (const rawId of nodeIds) {
        const id = rawId.trim();
        if (!id) continue;
        if (onlyIfNotLive) {
            const mounted = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
            if (mounted?.classList.contains(HIGHLIGHT_LIVE_CLASS)) continue;
        }
        const existing = pendingNodeRetries.get(id);
        if (preserveLive && existing?.live) {
            continue;
        }
        cancelPendingRetries(id);
        pendingNodeRetries.set(id, { token, live: isLive, timers: [] });
        scheduledIds.push(id);
    }
    if (!scheduledIds.length) return;

    const lastDelayIndex = RETRY_DELAYS.length - 1;
    RETRY_DELAYS.forEach((delay, delayIndex) => {
        for (const id of scheduledIds) {
            const entry = pendingNodeRetries.get(id);
            if (!entry || entry.token !== token) continue;
            const timer = window.setTimeout(() => {
                const current = pendingNodeRetries.get(id);
                if (!current || current.token !== token) return;
                const element = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
                if (element) {
                    cancelPendingRetries(id);
                    if (preserveLive && element.classList.contains(HIGHLIGHT_LIVE_CLASS)) {
                        return;
                    }
                    const prevTimer = clearTimers.get(element);
                    if (prevTimer !== undefined) window.clearTimeout(prevTimer);
                    elementTokens.set(element, token);
                    element.dataset.assistantBadge = badgeLabel;
                    element.classList.add(HIGHLIGHT_CLASS);
                    if (isLive) element.classList.add(HIGHLIGHT_LIVE_CLASS);
                    else element.classList.remove(HIGHLIGHT_LIVE_CLASS);
                    if (shouldPopIn) {
                        element.classList.remove(HIGHLIGHT_POP_CLASS);
                        void element.offsetWidth;
                        element.classList.add(HIGHLIGHT_POP_CLASS);
                    } else {
                        element.classList.remove(HIGHLIGHT_POP_CLASS);
                    }
                    const nextTimer = window.setTimeout(() => {
                        if (elementTokens.get(element) !== token) return;
                        element.classList.remove(HIGHLIGHT_CLASS, HIGHLIGHT_LIVE_CLASS, HIGHLIGHT_POP_CLASS);
                        delete element.dataset.assistantBadge;
                        clearTimers.delete(element);
                    }, durationMs);
                    clearTimers.set(element, nextTimer);
                    return;
                }
                if (delayIndex === lastDelayIndex) {
                    pendingNodeRetries.delete(id);
                }
            }, delay);
            entry.timers.push(timer);
        }
    });
}

/**
 * 导演镜头推近特写时，轻柔压暗无关节点以突出当前站点；
 * 切到全景总览、用户接管画布或回合结束时立刻恢复全亮。
 * 仅由 CanvasAgentStageOverlay 声明式同步，保持单一所有权。
 */
export function applyAgentSpotlightDimming(
    container: HTMLElement | null,
    focusNodeIds: readonly string[],
    active: boolean,
    extraParentIds: readonly string[] = [],
) {
    if (!container || typeof window === "undefined") return;

    const focusSet = new Set<string>();
    if (active) {
        for (const rawId of focusNodeIds) {
            const id = rawId.trim();
            if (id) focusSet.add(id);
        }
    }

    if (!active || focusSet.size === 0) {
        delete container.dataset[SPOTLIGHT_CONTAINER_ATTR];
        container.querySelectorAll<HTMLElement>("[data-agent-spotlight-focus]").forEach((el) => {
            delete el.dataset[SPOTLIGHT_FOCUS_ATTR];
        });
        return;
    }

    const expandedFocusSet = new Set(focusSet);
    for (const rawParentId of extraParentIds) {
        const parentId = rawParentId.trim();
        if (parentId) expandedFocusSet.add(parentId);
    }

    // 一次查询缓存当前聚焦元素，并顺带补充已挂载元素的父画板 ID。
    const resolvedElements = new Map<string, HTMLElement>();
    for (const id of focusSet) {
        const el = container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
        if (!el) continue;
        resolvedElements.set(id, el);
        const parentId = el.dataset.canvasParentId?.trim();
        if (parentId) expandedFocusSet.add(parentId);
    }

    container.querySelectorAll<HTMLElement>("[data-agent-spotlight-focus]").forEach((el) => {
        const id = el.dataset.nodeId;
        if (!id || !expandedFocusSet.has(id)) {
            delete el.dataset[SPOTLIGHT_FOCUS_ATTR];
        }
    });
    for (const id of expandedFocusSet) {
        const el = resolvedElements.get(id) ?? container.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
        if (el) el.dataset[SPOTLIGHT_FOCUS_ATTR] = "true";
    }
    container.dataset[SPOTLIGHT_CONTAINER_ATTR] = "active";
}
