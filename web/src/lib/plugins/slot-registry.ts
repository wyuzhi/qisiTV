import { Blocks } from "lucide-react";
import { createElement, useSyncExternalStore } from "react";
import {
    type CanvasNodeDefinition,
    registerNodeDefinitions,
    registerPluginCanvasNodes,
    unregisterNodeDefinitions,
} from "@/lib/canvas/node-registry";
import {
    registerAddNodeMenuCommands,
    registerToolbarTools,
    type ToolContext,
    type ToolbarId,
} from "@/lib/canvas/tool-registry";
import { disposePluginEvents } from "@/lib/plugins/plugin-events";
import { getRegisteredPlugin } from "@/lib/plugins/plugin-registry";
import { usePluginStore } from "@/stores/use-plugin-store";
import type {
    GenerationSubmitContext,
    GenerationSubmitPatch,
    PluginCanvasNodeSlotContribution,
    PluginSlotMap,
    PluginSlotName,
} from "@/lib/plugins/plugin-types";

export const RUNTIME_SLOT_NAMES: readonly PluginSlotName[] = Object.freeze([
    "canvas.node",
    "canvas.addNodeMenu",
    "canvas.toolbar.main",
    "canvas.toolbar.selection",
    "canvas.toolbar.nodeHover",
    "canvas.contextMenu",
    "canvas.nodePanel",
    "canvas.sidePanel",
    "canvas.promptActions",
    "generation.beforeSubmit",
    "assistant.toolCard",
    "assets.source",
    "assets.itemActions",
    "app.page",
    "app.sidebar",
    "app.command",
    "app.settings",
    "project.view",
    "pluginCenter.section",
    "timeline.toolbar",
    "timeline.export",
]);

export type SlotContributionEntry<K extends PluginSlotName = PluginSlotName> = {
    entryId: string;
    pluginId: string;
    slot: K;
    payload: PluginSlotMap[K];
    order: number;
};

const entriesBySlot = new Map<PluginSlotName, Array<SlotContributionEntry<any>>>();
const snapshotBySlot = new Map<PluginSlotName, ReadonlyArray<SlotContributionEntry<any>>>();
const EMPTY_ENTRIES: ReadonlyArray<SlotContributionEntry<any>> = Object.freeze([]);

const activeEntryIds = new Set<string>();
const cleanupByEntryId = new Map<string, () => void>();
const canvasNodeRenderersByType = new Map<
    string,
    { entryId: string; pluginId: string; contribution: PluginCanvasNodeSlotContribution }
>();
const canvasNodeOwnerByType = new Map<string, string>();
const listeners = new Set<() => void>();
let nextEntrySeq = 1;

function notifyListeners(): void {
    for (const listener of listeners) {
        try {
            listener();
        } catch (err) {
            console.warn("[slot-registry] Listener failed:", err);
        }
    }
}

function updateSlotSnapshot(slot: PluginSlotName): void {
    const bucket = entriesBySlot.get(slot);
    if (!bucket || bucket.length === 0) {
        snapshotBySlot.delete(slot);
        return;
    }
    const sorted = [...bucket].sort((a, b) => {
        const orderA = typeof (a.payload as { order?: number })?.order === "number" ? (a.payload as { order: number }).order : 0;
        const orderB = typeof (b.payload as { order?: number })?.order === "number" ? (b.payload as { order: number }).order : 0;
        if (orderA !== orderB) return orderA - orderB;
        return a.order - b.order;
    });
    snapshotBySlot.set(slot, Object.freeze(sorted));
}

function toCanvasNodeDefinition(pluginId: string, contribution: PluginCanvasNodeSlotContribution): CanvasNodeDefinition {
    const defaultSize = contribution.defaultSize ?? { width: 320, height: 220 };
    const nodeType = contribution.type || contribution.id || "";
    return {
        type: nodeType,
        label: contribution.label,
        defaultTitle: contribution.defaultTitle || contribution.label,
        defaultSize,
        minSize: contribution.minSize ?? {
            width: Math.min(240, defaultSize.width),
            height: Math.min(180, defaultSize.height),
        },
        icon: contribution.icon ?? createElement(Blocks, { "aria-hidden": true }),
        showInCreateMenu: contribution.allowCreateFromMenu ?? true,
        acceptsInputKind: contribution.acceptsInputKind,
        maxInputCount: contribution.maxInputCount,
        inputKind: contribution.inputKind,
        resourceKind: contribution.resourceKind,
        showOutputConnection: contribution.showOutputConnection ?? true,
        plugin: {
            pluginId,
            renderer: contribution.component ? "client" : "declarative",
            schema: contribution.schema ?? {},
        },
    };
}

function syncPluginCanvasNodeDefinitions(pluginId: string): void {
    unregisterNodeDefinitions(pluginId);
    const registered = getRegisteredPlugin(pluginId);
    const installed = usePluginStore.getState().installations.find((item) => item.manifest.id === pluginId);
    const manifestCanvasNodes = registered?.manifest.contributes.canvasNodes ?? installed?.manifest.contributes?.canvasNodes;
    if (manifestCanvasNodes?.length) {
        registerPluginCanvasNodes(pluginId, manifestCanvasNodes);
    }
    const nodeEntries = (entriesBySlot.get("canvas.node") ?? []) as Array<SlotContributionEntry<"canvas.node">>;
    const defs = nodeEntries
        .filter((entry) => entry.pluginId === pluginId)
        .map((entry) => toCanvasNodeDefinition(pluginId, entry.payload));
    if (defs.length > 0) {
        registerNodeDefinitions(defs, pluginId);
    }
}

export function isSlotEntryActive(entryId: string): boolean {
    return activeEntryIds.has(entryId);
}

export function contributeSlot<K extends PluginSlotName>(
    pluginId: string,
    slot: K,
    rawPayload: PluginSlotMap[K],
): () => void {
    const entryId = `${pluginId}:${slot}:${nextEntrySeq++}`;
    const order = nextEntrySeq;
    const raw = (rawPayload ?? {}) as Record<string, unknown>;
    const normalized: Record<string, unknown> = { ...raw };
    if (!normalized.component && typeof normalized.render === "function") {
        normalized.component = normalized.render;
    }
    if (!normalized.render && typeof normalized.component === "function") {
        normalized.render = normalized.component;
    }
    if (!normalized.label && typeof normalized.title === "string") {
        normalized.label = normalized.title;
    }
    if (!normalized.title && typeof normalized.label === "string") {
        normalized.title = normalized.label;
    }
    if (!normalized.handler && typeof (normalized.onSelect ?? normalized.run ?? normalized.onClick) === "function") {
        normalized.handler = normalized.onSelect ?? normalized.run ?? normalized.onClick;
    }
    if (!normalized.onSelect && typeof (normalized.handler ?? normalized.run ?? normalized.onClick) === "function") {
        normalized.onSelect = normalized.handler ?? normalized.run ?? normalized.onClick;
    }
    if (
        slot === "canvas.node" &&
        (typeof normalized.type !== "string" || !normalized.type.trim()) &&
        typeof normalized.id === "string" &&
        normalized.id.trim()
    ) {
        normalized.type = normalized.id.trim();
    }
    const payload = normalized as PluginSlotMap[K];
    const entry: SlotContributionEntry<K> = {
        entryId,
        pluginId,
        slot,
        payload,
        order,
    };

    let bucket = entriesBySlot.get(slot);
    if (!bucket) {
        bucket = [];
        entriesBySlot.set(slot, bucket);
    }
    bucket.push(entry);
    activeEntryIds.add(entryId);

    const bridgeDisposers: Array<() => void> = [];

    if (slot === "canvas.node") {
        const nodePayload = payload as PluginSlotMap["canvas.node"];
        const nodeType = nodePayload.type || nodePayload.id || "";
        if (nodeType) {
            canvasNodeOwnerByType.set(nodeType, pluginId);
            canvasNodeRenderersByType.set(nodeType, {
                entryId,
                pluginId,
                contribution: nodePayload,
            });
            syncPluginCanvasNodeDefinitions(pluginId);
            bridgeDisposers.push(() => {
                const current = canvasNodeRenderersByType.get(nodeType);
                if (current?.entryId === entryId) {
                    canvasNodeRenderersByType.delete(nodeType);
                }
                syncPluginCanvasNodeDefinitions(pluginId);
            });
        }
    } else if (slot === "canvas.addNodeMenu") {
        const menuPayload = payload as PluginSlotMap["canvas.addNodeMenu"] & { nodeType?: string };
        registerAddNodeMenuCommands([
            {
                id: `plugin:${pluginId}:addNodeMenu:${menuPayload.id}`,
                label: menuPayload.label,
                targetNodeType: typeof menuPayload.nodeType === "string" ? menuPayload.nodeType : undefined,
                icon: menuPayload.icon ?? createElement(Blocks, { className: "h-4 w-4", "aria-hidden": true }),
                section: "node",
                defaultOrder: menuPayload.order ?? 1100,
                applicable: (ctx) =>
                    activeEntryIds.has(entryId) && (!ctx.enabledPluginIds || ctx.enabledPluginIds.has(pluginId)),
                run: (ctx) => {
                    if (typeof menuPayload.onSelect === "function") {
                        void menuPayload.onSelect({
                            ...ctx,
                            position: { x: 0, y: 0 },
                            createNode: (input) => {
                                ctx.handlers.onAddExtensionNode(input.type);
                                return null;
                            },
                        } as Parameters<typeof menuPayload.onSelect>[0]);
                    } else if (typeof menuPayload.nodeType === "string" && menuPayload.nodeType) {
                        ctx.handlers.onAddExtensionNode(menuPayload.nodeType);
                    }
                },
            },
        ]);
    } else if (
        slot === "canvas.toolbar.main" ||
        slot === "canvas.toolbar.selection" ||
        slot === "canvas.toolbar.nodeHover"
    ) {
        const toolPayload = payload as PluginSlotMap["canvas.toolbar.main"];
        const toolbarId: ToolbarId =
            slot === "canvas.toolbar.main"
                ? "main"
                : slot === "canvas.toolbar.selection"
                  ? "selection"
                  : "node-hover";
        const toPluginToolContext = (ctx: ToolContext) => {
            const selectedNodes = ctx.selectedNodes ?? (ctx.node ? [ctx.node] : []);
            const selectedNodeIds = ctx.selectedNodeIds ?? selectedNodes.map((n) => n.id);
            return {
                selectedNodeIds,
                selectedNodes,
                hoveredNode: ctx.node ?? null,
            };
        };
        registerToolbarTools([
            {
                id: `plugin:${pluginId}:${toolbarId}:${toolPayload.id}`,
                toolbar: toolbarId,
                category: "create",
                label: toolPayload.label,
                icon: toolPayload.icon ?? createElement(Blocks, { className: "h-4 w-4", "aria-hidden": true }),
                defaultVisible: toolPayload.defaultVisible ?? true,
                defaultOrder: toolPayload.order ?? toolPayload.defaultOrder ?? 950,
                disabled:
                    typeof toolPayload.disabled === "function"
                        ? (ctx) => Boolean(toolPayload.disabled?.(toPluginToolContext(ctx)))
                        : undefined,
                active:
                    typeof toolPayload.active === "function"
                        ? (ctx) => Boolean(toolPayload.active?.(toPluginToolContext(ctx)))
                        : undefined,
                applicable: (ctx) => {
                    if (!activeEntryIds.has(entryId)) return false;
                    const predicate = toolPayload.applicable ?? toolPayload.when;
                    if (!predicate) return true;
                    return predicate(toPluginToolContext(ctx));
                },
                run: (ctx) => {
                    const handler = toolPayload.onClick ?? toolPayload.run;
                    void handler?.(toPluginToolContext(ctx));
                },
            },
        ]);
    }

    const cleanup = () => {
        if (!activeEntryIds.has(entryId)) return;
        activeEntryIds.delete(entryId);
        cleanupByEntryId.delete(entryId);
        const currentBucket = entriesBySlot.get(slot);
        if (currentBucket) {
            const idx = currentBucket.findIndex((item) => item.entryId === entryId);
            if (idx >= 0) {
                currentBucket.splice(idx, 1);
            }
            if (currentBucket.length === 0) {
                entriesBySlot.delete(slot);
            }
        }
        for (const dispose of bridgeDisposers) {
            try {
                dispose();
            } catch (err) {
                console.warn("[slot-registry] Bridge disposer failed:", err);
            }
        }
        updateSlotSnapshot(slot);
        notifyListeners();
    };

    cleanupByEntryId.set(entryId, cleanup);
    updateSlotSnapshot(slot);
    notifyListeners();

    return cleanup;
}

export function disposePluginContributions(pluginId: string): void {
    const entriesToDispose: Array<() => void> = [];
    for (const bucket of entriesBySlot.values()) {
        for (const entry of bucket) {
            if (entry.pluginId === pluginId) {
                const fn = cleanupByEntryId.get(entry.entryId);
                if (fn) entriesToDispose.push(fn);
            }
        }
    }
    for (const fn of entriesToDispose) {
        fn();
    }
    syncPluginCanvasNodeDefinitions(pluginId);
    disposePluginEvents(pluginId);
}

export function clearAllPluginContributions(): void {
    const allFns = Array.from(cleanupByEntryId.values());
    for (const fn of allFns) {
        fn();
    }
    entriesBySlot.clear();
    snapshotBySlot.clear();
    activeEntryIds.clear();
    cleanupByEntryId.clear();
    canvasNodeRenderersByType.clear();
    canvasNodeOwnerByType.clear();
    notifyListeners();
}

export function getPluginSlotEntries<K extends PluginSlotName>(slot: K): ReadonlyArray<SlotContributionEntry<K>> {
    return (snapshotBySlot.get(slot) as ReadonlyArray<SlotContributionEntry<K>> | undefined) ?? EMPTY_ENTRIES;
}

export function getPluginSlotItems<K extends PluginSlotName>(slot: K): Array<PluginSlotMap[K]> {
    return getPluginSlotEntries(slot).map((entry) => entry.payload);
}

export function subscribePluginSlots(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function usePluginSlot<K extends PluginSlotName>(slot: K): ReadonlyArray<SlotContributionEntry<K>> {
    return useSyncExternalStore(
        subscribePluginSlots,
        () => getPluginSlotEntries(slot),
        () => getPluginSlotEntries(slot),
    );
}

export function getPluginCanvasNodeRenderer(
    nodeType: string,
): { pluginId: string; contribution: PluginCanvasNodeSlotContribution } | undefined {
    const found = canvasNodeRenderersByType.get(nodeType);
    if (!found || !activeEntryIds.has(found.entryId)) return undefined;
    return {
        pluginId: found.pluginId,
        contribution: found.contribution,
    };
}

const KNOWN_EXTERNAL_CANVAS_NODE_PLUGINS: Readonly<Record<string, { pluginId: string; pluginName: string }>> = Object.freeze({
    "media-conversion": { pluginId: "beeftv-plugin-media-conversion", pluginName: "媒体转换节点" },
    "ai-art-critique": { pluginId: "beeftv-plugin-ai-art-critique", pluginName: "AI 审美批改" },
    "character-replacement": { pluginId: "beeftv-plugin-character-replacement", pluginName: "AI 角色替换工作室" },
});

export function getKnownExternalCanvasNodePlugin(
    nodeType: string,
): { pluginId: string; pluginName: string } | undefined {
    return KNOWN_EXTERNAL_CANVAS_NODE_PLUGINS[nodeType];
}

export function getPluginCanvasNodeOwner(nodeType: string): string | undefined {
    return (
        canvasNodeRenderersByType.get(nodeType)?.pluginId ??
        canvasNodeOwnerByType.get(nodeType) ??
        KNOWN_EXTERNAL_CANVAS_NODE_PLUGINS[nodeType]?.pluginId
    );
}

export async function runGenerationBeforeSubmitHooks(
    initialCtx: GenerationSubmitContext,
): Promise<{
    prompt: string;
    metadata: Record<string, unknown>;
    adjustedByPlugins: Array<{ pluginId: string; pluginName: string }>;
    notifications: string[];
}> {
    const entries = getPluginSlotEntries("generation.beforeSubmit");
    let prompt = initialCtx.prompt;
    let metadata = { ...(initialCtx.metadata ?? {}) };
    const adjustedByPlugins: Array<{ pluginId: string; pluginName: string }> = [];
    const notifications: string[] = [];

    for (const entry of entries) {
        if (entry.payload.nodeTypes?.length && !entry.payload.nodeTypes.includes(initialCtx.nodeType)) {
            continue;
        }
        try {
            const patch = await entry.payload.transform({
                ...initialCtx,
                prompt,
                metadata: { ...metadata },
            } as GenerationSubmitContext);
            if (!patch) continue;
            let modified = false;
            if (typeof patch.prompt === "string" && patch.prompt !== prompt) {
                prompt = patch.prompt;
                modified = true;
            }
            if (patch.metadata && Object.keys(patch.metadata).length > 0) {
                metadata = { ...metadata, ...patch.metadata };
                modified = true;
            }
            if (modified) {
                const pluginName =
                    getRegisteredPlugin(entry.pluginId)?.manifest.name ||
                    usePluginStore.getState().installations.find((item) => item.manifest.id === entry.pluginId)?.manifest.name ||
                    entry.pluginId;
                adjustedByPlugins.push({ pluginId: entry.pluginId, pluginName });
                notifications.push(`提示词已由插件「${pluginName}」调整`);
            }
        } catch (err) {
            console.warn(`[slot-registry] generation.beforeSubmit hook error (${entry.pluginId}):`, err);
        }
    }

    return {
        prompt,
        metadata,
        adjustedByPlugins,
        notifications,
    };
}

