import { nanoid } from "nanoid";

import { writeCanvasNodePrompt } from "@/lib/canvas/canvas-node-prompt";
import { defaultStoryboardRolePriority, storyboardAssetRoleForNode } from "@/lib/canvas/canvas-storyboard-assets";
import { applyCanvasConnectionPromptSync, buildOrderedCanvasResourceReferences, canvasResourceMentionToken } from "@/lib/canvas/canvas-resource-references";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type StoryboardAssetBinding, type StoryboardRow } from "@/types/canvas";

export function storyboardRowReferenceNodeIds(
    scriptNode: CanvasNodeData,
    row: StoryboardRow,
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    includeFirstFrame: boolean,
    targetNodeId?: string,
    targetType?: CanvasNodeData["type"],
) {
    const characterAssetIds = new Set((row.characters || []).map((character) => character.characterAssetId).filter((assetId): assetId is string => Boolean(assetId)));
    const characterNodeIds = nodes
        .filter((node) => node.metadata?.workflowKind === "character" && Boolean(node.metadata.characterAssetId) && characterAssetIds.has(node.metadata.characterAssetId!))
        .map((node) => node.id);
    const referenceIds = new Set([
        ...(scriptNode.metadata?.storyboard?.referenceNodeIds || []),
        ...(row.assetBindings || []).map((binding) => binding.nodeId),
        ...characterNodeIds,
        ...connections.filter((connection) => connection.toNodeId === scriptNode.id && connection.toHandleId === `row:${row.id}`).map((connection) => connection.fromNodeId),
        ...(targetNodeId ? connections.filter((connection) => !connection.relation && connection.toNodeId === targetNodeId).map((connection) => connection.fromNodeId) : []),
        ...(includeFirstFrame && row.imageNodeId ? [row.imageNodeId] : []),
    ]);
    if (!includeFirstFrame && row.imageNodeId) referenceIds.delete(row.imageNodeId);
    referenceIds.delete(scriptNode.id);
    if (targetNodeId) referenceIds.delete(targetNodeId);
    return Array.from(referenceIds).filter((nodeId) => {
        const node = nodes.find((candidate) => candidate.id === nodeId);
        if (!node) return false;
        if (targetType === CanvasNodeType.Image && (node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio)) return false;
        return true;
    });
}

function storyboardComposerReferencePrefix(referenceNodeIds: string[], nodes: CanvasNodeData[]) {
    const referenceIds = Array.from(new Set(referenceNodeIds));
    const referenceNodes = referenceIds.flatMap((nodeId) => {
        const node = nodes.find((candidate) => candidate.id === nodeId);
        return node ? [node] : [];
    });
    const mentions = buildOrderedCanvasResourceReferences(referenceNodes).map(canvasResourceMentionToken);
    return mentions.length ? `参考资产：${mentions.join(" ")}` : "";
}

export function storyboardComposerContent(prompt: string, referenceNodeIds: string[], nodes: CanvasNodeData[]) {
    const prefix = storyboardComposerReferencePrefix(referenceNodeIds, nodes);
    return prefix ? [prefix, prompt.trim()].filter(Boolean).join("\n") : prompt.trim();
}

const EMPTY_STORYBOARD_DIALOGUES = new Set(["无", "无对白", "无台词", "无旁白", "无语言", "略", "-", "—", "——", "none", "n/a", "nil"]);
const STORYBOARD_DIALOGUE_PREFIX = /^(?:对白|台词)[：:]\s*/u;
const STORYBOARD_DIALOGUE_QUOTES = /[“”"「」『』]/u;
const STORYBOARD_DIALOGUE_NORMALIZE = /[\s"'“”‘’「」『』]/gu;

export function storyboardVideoGeneratesAudio(metadata?: Record<string, unknown> | CanvasNodeData["metadata"] | null): boolean {
    if (!metadata) return false;
    const raw = (metadata as Record<string, unknown>).generateAudio;
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") return raw.trim().toLowerCase() === "true";
    return false;
}

function splitStoryboardDialogueSpeaker(dialogue: string): [string, string] | null {
    const match = dialogue.match(/^([^：:]+)[：:](.*)$/su);
    if (!match) return null;
    const speaker = match[1].trim();
    const line = match[2].trim();
    if (!speaker || !line || Array.from(speaker).length > 12) return null;
    if (/[。！？，,.!?\n]/u.test(speaker)) return null;
    return [speaker, line];
}

function containsQuotedDialogueLine(motion: string, line: string): boolean {
    return ([
        ["“", "”"],
        ["\"", "\""],
        ["「", "」"],
        ["『", "』"],
        ["‘", "’"],
    ] as const).some(([open, close]) => motion.includes(`${open}${line}${close}`));
}

function storyboardPromptContainsDialogue(motion: string, dialogue: string): boolean {
    const normMotion = motion.replace(STORYBOARD_DIALOGUE_NORMALIZE, "");
    const normDialogue = dialogue.replace(STORYBOARD_DIALOGUE_NORMALIZE, "");
    if (!normMotion || !normDialogue) return false;
    if (normMotion.includes(normDialogue)) return true;
    const split = splitStoryboardDialogueSpeaker(dialogue);
    if (split) {
        const cleanLine = split[1].replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu, "").trim();
        if (cleanLine && containsQuotedDialogueLine(motion, cleanLine)) return true;
        const normLine = cleanLine.replace(STORYBOARD_DIALOGUE_NORMALIZE, "");
        if (Array.from(normLine).length >= 4 && normMotion.includes(normLine)) return true;
    }
    return false;
}

function formatStoryboardDialogueClause(dialogue: string): string {
    if (STORYBOARD_DIALOGUE_QUOTES.test(dialogue)) return `对白：${dialogue}`;
    const split = splitStoryboardDialogueSpeaker(dialogue);
    if (split) return `对白：${split[0]}：“${split[1]}”`;
    return `对白：“${dialogue}”`;
}

// 与后端 compileStoryboardVideoPrompt 同源：视频开启原生声音且分镜行有对白时，
// 把尚未写进动作提示词的台词编入视频草稿，避免音画同出模型漏读分镜表对白列。
export function compileStoryboardVideoPrompt(motion: string, dialogue: string, generateAudio: boolean): string {
    if (!generateAudio) return motion;
    const cleanedDialogue = dialogue.trim().replace(STORYBOARD_DIALOGUE_PREFIX, "").trim();
    if (!cleanedDialogue || EMPTY_STORYBOARD_DIALOGUES.has(cleanedDialogue.toLowerCase())) return motion;
    const trimmedMotion = motion.trim();
    if (storyboardPromptContainsDialogue(trimmedMotion, cleanedDialogue)) return motion;
    const clause = formatStoryboardDialogueClause(cleanedDialogue);
    return trimmedMotion ? `${trimmedMotion}\n${clause}` : clause;
}

export function storyboardRowVideoPrompt(row: StoryboardRow, generateAudio: boolean): string {
    const rawMotion = (row.videoMotionPrompt || row.plotDescription || "").trim();
    return compileStoryboardVideoPrompt(rawMotion, row.dialogue || "", generateAudio);
}

export function reconcileStoryboardTargetConnections(
    connections: CanvasConnection[],
    scriptNode: CanvasNodeData,
    row: StoryboardRow,
    targetNodeId: string,
    referenceNodeIds: string[],
) {
    const desired = new Set(referenceNodeIds.filter((nodeId) => nodeId !== targetNodeId && nodeId !== scriptNode.id));
    const outputHandleId = `row:${row.id}`;
    let hasOutputEdge = false;
    let changed = false;
    const next: CanvasConnection[] = [];
    for (const connection of connections) {
        if (connection.storyboardRowId === row.id && connection.toNodeId === targetNodeId) {
            if (connection.relation === "storyboard-output" && connection.fromNodeId !== scriptNode.id) {
                changed = true;
                continue;
            }
            if (connection.relation === "storyboard-asset-reference" && !desired.has(connection.fromNodeId)) {
                changed = true;
                continue;
            }
        }
        if (connection.fromNodeId === scriptNode.id && connection.toNodeId === targetNodeId && connection.fromHandleId === outputHandleId) {
            if (hasOutputEdge) {
                changed = true;
                continue;
            }
            hasOutputEdge = true;
            if (connection.relation === "storyboard-output" && connection.storyboardRowId === row.id) {
                next.push(connection);
            } else {
                changed = true;
                next.push({ ...connection, relation: "storyboard-output", storyboardRowId: row.id });
            }
            continue;
        }
        next.push(connection);
    }
    if (!hasOutputEdge) {
        changed = true;
        next.push({ id: nanoid(), fromNodeId: scriptNode.id, toNodeId: targetNodeId, fromHandleId: outputHandleId, relation: "storyboard-output", storyboardRowId: row.id });
    }
    desired.forEach((fromNodeId) => {
        if (!next.some((connection) => connection.fromNodeId === fromNodeId && connection.toNodeId === targetNodeId)) {
            changed = true;
            next.push({ id: nanoid(), fromNodeId, toNodeId: targetNodeId, relation: "storyboard-asset-reference", storyboardRowId: row.id });
        }
    });
    return changed ? next : connections;
}

export function bindingForConnectedNode(node: CanvasNodeData): StoryboardAssetBinding | null {
    const role = storyboardAssetRoleForNode(node);
    return role ? { nodeId: node.id, role, priority: defaultStoryboardRolePriority(role) } : null;
}

export function isStoryboardPreviewAsset(node: CanvasNodeData) {
    return node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Drawing || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio || node.metadata?.workflowKind === "character";
}

const STORYBOARD_REFERENCE_HEADER_LINE = /^参考资产：(?:\s*@\[node:[^\]]+\])*\s*$/u;

function sameStringArray(left: string[], right: string[]) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function replaceLeadingReferenceHeader(draft: string, nextPrefix: string): string | null {
    const newlineIndex = draft.indexOf("\n");
    const firstLine = newlineIndex >= 0 ? draft.slice(0, newlineIndex) : draft;
    if (!STORYBOARD_REFERENCE_HEADER_LINE.test(firstLine)) return null;
    if (newlineIndex < 0) return nextPrefix;
    const body = draft.slice(newlineIndex + 1);
    return nextPrefix ? `${nextPrefix}\n${body}` : body;
}

function stripEmptyStoryboardReferenceHeader(draft: string) {
    return draft.replace(/^参考资产：[ \t]*(?:\n|$)/u, "");
}

export function syncBoundStoryboardTargetsForRows(
    scriptNode: CanvasNodeData,
    prevRows: StoryboardRow[],
    nextRows: StoryboardRow[],
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    prevConnections: CanvasConnection[] = connections,
): { nodes: CanvasNodeData[]; connections: CanvasConnection[] } {
    const prevById = new Map(prevRows.map((row) => [row.id, row]));
    const nextScriptNode: CanvasNodeData = {
        ...scriptNode,
        metadata: {
            ...scriptNode.metadata,
            storyboard: {
                rows: nextRows,
                visibleColumns: scriptNode.metadata?.storyboard?.visibleColumns || ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
                referenceNodeIds: scriptNode.metadata?.storyboard?.referenceNodeIds || [],
            },
        },
    };
    const syncTargets = new Map<
        string,
        {
            expectedType: CanvasNodeData["type"];
            allowedOldDrafts: Set<string>;
            nextComposer: string;
            nextPrefix: string;
            promptChanged: boolean;
            refsChanged: boolean;
        }
    >();
    let nextConnections = connections;
    for (const nextRow of nextRows) {
        const prevRow = prevById.get(nextRow.id);
        if (!prevRow) continue;
        const nextBindingIds = new Set((nextRow.assetBindings || []).map((binding) => binding.nodeId));
        const removedBindingIds = new Set((prevRow.assetBindings || []).map((binding) => binding.nodeId).filter((nodeId) => !nextBindingIds.has(nodeId)));
        if (removedBindingIds.size > 0) {
            const rowHandleId = `row:${nextRow.id}`;
            const filtered = nextConnections.filter((connection) => !(connection.toNodeId === scriptNode.id && connection.toHandleId === rowHandleId && removedBindingIds.has(connection.fromNodeId)));
            if (filtered.length !== nextConnections.length) nextConnections = filtered;
        }
        if (nextRow.imageNodeId) {
            const imageNode = nodes.find((node) => node.id === nextRow.imageNodeId && node.type === CanvasNodeType.Image);
            if (imageNode) {
                const prevRefIds = storyboardRowReferenceNodeIds(scriptNode, prevRow, nodes, prevConnections, false, nextRow.imageNodeId, CanvasNodeType.Image);
                const nextRefIds = storyboardRowReferenceNodeIds(nextScriptNode, nextRow, nodes, nextConnections, false, nextRow.imageNodeId, CanvasNodeType.Image);
                const promptChanged = (nextRow.imageGenerationPrompt || "") !== (prevRow.imageGenerationPrompt || "");
                const refsChanged = !sameStringArray(prevRefIds, nextRefIds);
                if (promptChanged || refsChanged) {
                    nextConnections = reconcileStoryboardTargetConnections(nextConnections, nextScriptNode, nextRow, nextRow.imageNodeId, nextRefIds);
                    const oldRaw = (prevRow.imageGenerationPrompt || prevRow.plotDescription || "").trim();
                    const nextRaw = (nextRow.imageGenerationPrompt || nextRow.plotDescription || "").trim();
                    syncTargets.set(nextRow.imageNodeId, {
                        expectedType: CanvasNodeType.Image,
                        allowedOldDrafts: new Set([
                            "",
                            prevRow.imageGenerationPrompt || "",
                            oldRaw,
                            storyboardComposerContent(oldRaw, prevRefIds, nodes),
                            storyboardComposerContent(oldRaw, nextRefIds, nodes),
                            nextRow.imageGenerationPrompt || "",
                            nextRaw,
                            storyboardComposerContent(nextRaw, prevRefIds, nodes),
                            storyboardComposerContent(nextRaw, nextRefIds, nodes),
                        ]),
                        nextComposer: storyboardComposerContent(nextRaw, nextRefIds, nodes),
                        nextPrefix: storyboardComposerReferencePrefix(nextRefIds, nodes),
                        promptChanged,
                        refsChanged,
                    });
                }
            }
        }
        if (nextRow.videoNodeId) {
            const videoNode = nodes.find((node) => node.id === nextRow.videoNodeId && node.type === CanvasNodeType.Video);
            if (videoNode) {
                const includeFirstFrame = Boolean(videoNode.metadata?.videoStartFrameNodeId || videoNode.metadata?.videoEditOperation === "image_to_video");
                const prevRefIdsNoFrame = storyboardRowReferenceNodeIds(scriptNode, prevRow, nodes, prevConnections, false, nextRow.videoNodeId);
                const prevRefIdsWithFrame = storyboardRowReferenceNodeIds(scriptNode, prevRow, nodes, prevConnections, true, nextRow.videoNodeId);
                const nextRefIdsNoFrame = storyboardRowReferenceNodeIds(nextScriptNode, nextRow, nodes, nextConnections, false, nextRow.videoNodeId);
                const nextRefIdsWithFrame = storyboardRowReferenceNodeIds(nextScriptNode, nextRow, nodes, nextConnections, true, nextRow.videoNodeId);
                const prevActiveRefIds = includeFirstFrame ? prevRefIdsWithFrame : prevRefIdsNoFrame;
                const nextActiveRefIds = includeFirstFrame ? nextRefIdsWithFrame : nextRefIdsNoFrame;
                const generateAudio = storyboardVideoGeneratesAudio(videoNode.metadata);
                const oldRaw = (prevRow.videoMotionPrompt || prevRow.plotDescription || "").trim();
                const nextRaw = (nextRow.videoMotionPrompt || nextRow.plotDescription || "").trim();
                const oldCompiled = compileStoryboardVideoPrompt(oldRaw, prevRow.dialogue || "", generateAudio);
                const nextCompiled = compileStoryboardVideoPrompt(nextRaw, nextRow.dialogue || "", generateAudio);
                const promptChanged = (nextRow.videoMotionPrompt || "") !== (prevRow.videoMotionPrompt || "") || oldCompiled !== nextCompiled;
                const refsChanged = !sameStringArray(prevActiveRefIds, nextActiveRefIds);
                if (promptChanged || refsChanged) {
                    nextConnections = reconcileStoryboardTargetConnections(nextConnections, nextScriptNode, nextRow, nextRow.videoNodeId, nextActiveRefIds);
                    syncTargets.set(nextRow.videoNodeId, {
                        expectedType: CanvasNodeType.Video,
                        allowedOldDrafts: new Set([
                            "",
                            prevRow.videoMotionPrompt || "",
                            oldRaw,
                            oldCompiled,
                            storyboardComposerContent(oldRaw, prevRefIdsNoFrame, nodes),
                            storyboardComposerContent(oldRaw, prevRefIdsWithFrame, nodes),
                            storyboardComposerContent(oldRaw, nextRefIdsNoFrame, nodes),
                            storyboardComposerContent(oldRaw, nextRefIdsWithFrame, nodes),
                            storyboardComposerContent(oldCompiled, prevRefIdsNoFrame, nodes),
                            storyboardComposerContent(oldCompiled, prevRefIdsWithFrame, nodes),
                            storyboardComposerContent(oldCompiled, nextRefIdsNoFrame, nodes),
                            storyboardComposerContent(oldCompiled, nextRefIdsWithFrame, nodes),
                            nextRow.videoMotionPrompt || "",
                            nextRaw,
                            nextCompiled,
                            storyboardComposerContent(nextRaw, prevRefIdsNoFrame, nodes),
                            storyboardComposerContent(nextRaw, prevRefIdsWithFrame, nodes),
                            storyboardComposerContent(nextRaw, nextRefIdsNoFrame, nodes),
                            storyboardComposerContent(nextRaw, nextRefIdsWithFrame, nodes),
                            storyboardComposerContent(nextCompiled, prevRefIdsNoFrame, nodes),
                            storyboardComposerContent(nextCompiled, prevRefIdsWithFrame, nodes),
                            storyboardComposerContent(nextCompiled, nextRefIdsNoFrame, nodes),
                            storyboardComposerContent(nextCompiled, nextRefIdsWithFrame, nodes),
                        ]),
                        nextComposer: storyboardComposerContent(nextCompiled, nextActiveRefIds, nodes),
                        nextPrefix: storyboardComposerReferencePrefix(nextActiveRefIds, nodes),
                        promptChanged,
                        refsChanged,
                    });
                }
            }
        }
    }
    if (prevRows === nextRows && syncTargets.size === 0) {
        return { nodes, connections: nextConnections };
    }
    let nextNodes = nodes.map((node) => {
        if (node.id === scriptNode.id) return nextScriptNode;
        const sync = syncTargets.get(node.id);
        if (!sync || node.type !== sync.expectedType) return node;
        const rawDraft = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
        const currentDraft = rawDraft.trim();
        if (sync.allowedOldDrafts.has(currentDraft) || sync.allowedOldDrafts.has(rawDraft)) {
            return writeCanvasNodePrompt(node, sync.nextComposer, { clearPromptTemplate: sync.promptChanged });
        }
        if (sync.refsChanged) {
            const updatedHeader = replaceLeadingReferenceHeader(currentDraft, sync.nextPrefix);
            if (updatedHeader !== null) return writeCanvasNodePrompt(node, updatedHeader);
        }
        return node;
    });
    if (nextConnections !== connections) {
        const promptSynced = applyCanvasConnectionPromptSync(nodes, connections, nextNodes, nextConnections);
        nextNodes = promptSynced.map((node) => {
            if (!syncTargets.has(node.id)) return node;
            const current = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
            const cleaned = stripEmptyStoryboardReferenceHeader(current);
            return cleaned === current ? node : writeCanvasNodePrompt(node, cleaned);
        });
    }
    return { nodes: nextNodes, connections: nextConnections };
}
