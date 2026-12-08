import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { PromptTemplateOperation } from "@/lib/prompts";
import { STORYBOARD_HEADER_HEIGHT, STORYBOARD_ROW_HEIGHT, storyboardTableHeight } from "@/lib/canvas/canvas-storyboard-layout";
import { normalizeStoryboardAssetBindings } from "@/lib/canvas/canvas-storyboard-assets";
import { bindingForConnectedNode, reconcileStoryboardTargetConnections, storyboardComposerContent, storyboardRowReferenceNodeIds, storyboardRowVideoPrompt, storyboardVideoGeneratesAudio, syncBoundStoryboardTargetsForRows } from "@/lib/canvas/canvas-storyboard-materializer";
import { canvasNodeHasCommittedContent } from "@/lib/canvas/canvas-node-prompt";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { isFrameNode } from "@/lib/canvas/canvas-frame";
import { NODE_MODEL_GENERATION_PARAMS, TRANSIENT_TASK_TELEMETRY_KEYS } from "@/lib/canvas/canvas-node-metadata-contract";
import { nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { canvasNodeResourceId } from "@/lib/canvas/canvas-resource-id";
import { canvasNodeMentionToken, canvasResourceMentionToken, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { normalizeCanvasMediaNodeSemantics } from "@/lib/canvas/canvas-node-semantics";
import { batchReferenceHandleY } from "@/lib/canvas/canvas-batch-table";
import { scopedLocalStorage } from "@/lib/user-scope";
import type { GenerationTask } from "@/services/api/task-center";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type ConnectionHandle, type Position, type StoryboardColumn, type StoryboardRow } from "@/types/canvas";

export function createCanvasNode(type: CanvasNodeTypeId, position: Position, metadata?: CanvasNodeMetadata): CanvasNodeData {
    const builtinSpec = type in NODE_DEFAULT_SIZE ? getNodeSpec(type as CanvasNodeType) : undefined;
    const pluginDefinition = getNodeDefinition(type);
    const pluginSpec = pluginDefinition?.plugin
        ? {
              width: pluginDefinition.defaultSize.width,
              height: pluginDefinition.defaultSize.height,
              title: pluginDefinition.defaultTitle,
              metadata: pluginDefinition.defaultMetadata,
          }
        : undefined;
    const spec = pluginSpec || builtinSpec || (pluginDefinition
        ? {
              width: pluginDefinition.defaultSize.width,
              height: pluginDefinition.defaultSize.height,
              title: pluginDefinition.defaultTitle,
              metadata: pluginDefinition.defaultMetadata,
          }
        : undefined);
    if (!spec) throw new Error(`未注册的画布节点类型：${type}`);
    const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();

    return normalizeCanvasMediaNodeSemantics({
        id,
        type,
        title: spec.title,
        createdAt: now,
        updatedAt: now,
        position: {
            x: position.x - spec.width / 2,
            y: position.y - spec.height / 2,
        },
        width: spec.width,
        height: spec.height,
        metadata: type === CanvasNodeType.Script
            ? { ...spec.metadata, ...metadata, storyboard: metadata?.storyboard || { rows: [1, 2, 3].map((shotNumber) => createStoryboardRow(shotNumber)), visibleColumns: ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"], referenceNodeIds: [] } }
            : { ...spec.metadata, ...metadata, ...(type === CanvasNodeType.Drawing ? { drawingId: metadata?.drawingId || `${id}-document` } : {}) },
    });
}

export function createStoryboardRow(shotNumber: number, patch: Partial<StoryboardRow> = {}): StoryboardRow {
    return {
        id: `shot-${Date.now()}-${shotNumber}-${Math.random().toString(36).slice(2, 6)}`,
        shotNumber,
        durationSeconds: 6,
        plotDescription: "",
        dialogue: "",
        characters: [],
        narrativeIntent: "",
        viewerPOV: "",
        performanceBlocking: "",
        shotSize: "",
        emotion: "",
        lightingAndAtmosphere: "",
        audioEffects: "",
        camera: "",
        motion: "",
        timeBeats: "",
        imageGenerationPrompt: "",
        videoMotionPrompt: "",
        mustHave: [],
        optionalDetails: [],
        continuityOut: "",
        negativePrompt: "",
        assetBindings: [],
        status: "idle",
        ...patch,
    };
}

// 有结构化变量时由服务端按最新平台模板和用户偏好编译；变量被清除表示用户已做镜头级手动覆盖。
export function storyboardPromptTemplateMetadata(row: StoryboardRow, kind: "image" | "video"): Pick<CanvasNodeMetadata, "promptTemplateOperation" | "promptTemplateVariables"> {
    const variables = kind === "image" ? row.imagePromptTemplateVariables : row.videoPromptTemplateVariables;
    return variables
        ? { promptTemplateOperation: kind === "image" ? PromptTemplateOperation.StoryboardFirstFrame : PromptTemplateOperation.StoryboardVideo, promptTemplateVariables: variables }
        : { promptTemplateOperation: undefined, promptTemplateVariables: undefined };
}

export function cinematicStoryboardColumns(columns?: StoryboardColumn[]): StoryboardColumn[] {
    return Array.from(new Set([
        "shotNumber",
        "durationSeconds",
        "videoMotionPrompt",
        "dialogue",
        "assets",
        ...(columns || []),
        "shotSize",
        "narrativeIntent",
        "viewerPOV",
        "performanceBlocking",
        "camera",
        "motion",
        "timeBeats",
        "lightingAndAtmosphere",
        "continuityOut",
        "negativePrompt",
    ])) as StoryboardColumn[];
}

// 分镜文本任务的模型侧输出契约，字段与 storyboardRowsFromTask 的解析结构一一对应。
// 后端只有带 metadata.promptTemplateOperation 的任务才会编译服务端分镜模板（含 JSON 契约），
// 章节分镜走的是自定义 prompt，缺这段约束时模型会按自然语言习惯返回 Markdown 表格，解析阶段拿不到 rows。
export function storyboardRowsOutputContract(requirement: string) {
    return [
        "【受保护输出契约】",
        "- 只返回一个 JSON 对象，不要 Markdown、表格、代码块、注释或任何解释文字。",
        `- 顶层固定为 {"title": string, "rows": object[]}，rows 至少 1 项。${requirement}`,
        "- rows 每项对应一个镜头，按剧情顺序排列；字段缺失时填空字符串或空数组，不要省略字段：",
        "  shotNumber（整数，从 1 递增）、durationSeconds（整数，1-60）、plotDescription（本镜可见的剧情与关键动作）、",
        "  dialogue（本镜实际念出的台词或简短旁白，超长必须拆镜）、characters（本镜出现的角色名数组）、",
        "  narrativeIntent、viewerPOV、performanceBlocking、shotSize（景别）、emotion、lightingAndAtmosphere、",
        "  audioEffects、camera、motion、timeBeats、imageGenerationPrompt（首帧画面提示词）、",
        "  videoMotionPrompt（运镜与结尾状态）、continuityOut、negativePrompt、",
        "  mustHave（数组，最多 3 项）、optionalDetails（数组）。",
        "- 镜头数量以完整覆盖剧情因果、人物关系和关键台词为准，不要为压缩数量删减关键情节。",
    ].join("\n");
}

// 文本任务的 result_json 外层是 {mode, reasoning, text} 包装，分镜表在 text 字段的内层 JSON 字符串里；
// 历史模板路径可能直接落 {title, rows}。两种结构都要能解析，内层再做代码块剥离与首尾大括号截取兜底，
// 模型偶发违反契约（包 ```json 或混入解释文字）时仍能取出分镜表。
function parseStoryboardRowsPayload(raw: string): { title?: string; rows?: Array<Partial<StoryboardRow>> } {
    const parsed = JSON.parse(raw) as { title?: string; rows?: Array<Partial<StoryboardRow>>; text?: unknown };
    if (Array.isArray(parsed.rows)) return parsed;
    if (typeof parsed.text === "string" && parsed.text.trim()) {
        const inner = parsed.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
        const start = inner.indexOf("{");
        const end = inner.lastIndexOf("}");
        if (start >= 0 && end > start) {
            try {
                const innerParsed = JSON.parse(inner.slice(start, end + 1)) as { title?: string; rows?: Array<Partial<StoryboardRow>> };
                if (Array.isArray(innerParsed.rows)) return innerParsed;
            } catch {
                // 内层不是合法 JSON 时落到外层结构，由调用方的缺行校验统一报错。
            }
        }
    }
    return parsed;
}

export function storyboardRowsFromTask(task: GenerationTask) {
    const result = parseStoryboardRowsPayload(task.resultJson || "{}");
    if (!Array.isArray(result.rows) || !result.rows.length) throw new Error("分镜任务没有返回镜头行");
    return {
        title: result.title?.trim(),
        rows: result.rows.map((row, index) => {
            const next = createStoryboardRow(index + 1, {
                ...row,
                id: `shot-${Date.now()}-${index + 1}-${Math.random().toString(36).slice(2, 6)}`,
                shotNumber: index + 1,
                status: "idle",
                assetBindings: normalizeStoryboardAssetBindings(row.assetBindings),
            });
            next.characters = Array.isArray(row.characters) ? row.characters : [];
            next.mustHave = Array.isArray(row.mustHave) ? row.mustHave : [];
            next.optionalDetails = Array.isArray(row.optionalDetails) ? row.optionalDetails : [];
            return next;
        }),
    };
}


export function applyNodeConfigPatch(node: CanvasNodeData, patch: Partial<CanvasNodeMetadata>) {
    const safePatch = patch || {};
    const nextPatch = resetGenerationParamsOnModelSwitch(node, safePatch);
    const next = { ...node, metadata: { ...node.metadata, ...nextPatch } };
    const spec = node.type === CanvasNodeType.Video ? NODE_DEFAULT_SIZE[CanvasNodeType.Video] : NODE_DEFAULT_SIZE[CanvasNodeType.Image];
    const size = typeof safePatch.size === "string" && !node.metadata?.content ? nodeSizeFromRatio(safePatch.size, spec.width, spec.height) : null;
    return size && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) ? { ...next, ...size, position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 } } : next;
}

// 切换模型（不同模型标识）时，节点级生成参数必须随旧模型一起失效，回落全局配置；
// 显式传入的同批 patch（如用户同时调整了参数）仍然优先。
function resetGenerationParamsOnModelSwitch(node: CanvasNodeData, patch: Partial<CanvasNodeMetadata>): Partial<CanvasNodeMetadata> {
    if (typeof patch.model !== "string" || patch.model === node.metadata?.model) {
        return patch;
    }
    const reset: Partial<CanvasNodeMetadata> = {};
    for (const key of NODE_MODEL_GENERATION_PARAMS) {
        reset[key] = undefined;
    }
    return { ...reset, ...patch };
}

/**
 * 连线落到目标节点上的吸附点。单端口一侧取边的正中——与 connectionHandleY 保持同一个
 * 口径，否则吸附点和实际画出来的线会对不上（这两处是同一规则的两份实现，改一处必错）。
 */
export function getConnectionTargetAnchor(node: CanvasNodeData, current: ConnectionHandle, handleId?: string, scrollTop = 0) {
    return {
        x: current.handleType === "source" ? node.position.x : node.position.x + node.width,
        y: batchReferenceHandleY(node, handleId) ?? storyboardHandleY(node, handleId, scrollTop) ?? node.position.y + node.height / 2,
    };
}

export function storyboardHandleAtY(node: CanvasNodeData, worldY: number, scrollTop = 0) {
    const rows = node.metadata?.storyboard?.rows || [];
    const localY = worldY - node.position.y - STORYBOARD_HEADER_HEIGHT;
    const tableHeight = storyboardTableHeight(node.height, node.metadata?.storyboardComposerHeight);
    if (rows.length && localY >= 0 && localY <= tableHeight) {
        const index = Math.max(0, Math.min(rows.length - 1, Math.floor((localY + scrollTop) / STORYBOARD_ROW_HEIGHT)));
        return `row:${rows[index].id}`;
    }
    const composerTop = node.height - (node.metadata?.storyboardComposerHeight || 104);
    if (worldY >= node.position.y + composerTop && worldY <= node.position.y + node.height) return "storyboard:context";
    return undefined;
}

function storyboardHandleY(node: CanvasNodeData, handleId?: string, scrollTop = 0) {
    if (node.type !== CanvasNodeType.Script) return undefined;
    if (handleId === "storyboard:context") return node.position.y + node.height - (node.metadata?.storyboardComposerHeight || 104) / 2;
    if (!handleId?.startsWith("row:")) return undefined;
    const rowId = handleId.slice(4);
    const index = (node.metadata?.storyboard?.rows || []).findIndex((row) => row.id === rowId);
    if (index < 0) return undefined;
    const tableHeight = storyboardTableHeight(node.height, node.metadata?.storyboardComposerHeight);
    return node.position.y + STORYBOARD_HEADER_HEIGHT + clamp(index * STORYBOARD_ROW_HEIGHT + STORYBOARD_ROW_HEIGHT / 2 - scrollTop, 4, tableHeight - 4);
}

export function normalizeConnection(firstNodeId: string, secondNodeId: string, nodes: CanvasNodeData[], firstHandleType: "source" | "target") {
    const first = nodes.find((node) => node.id === firstNodeId);
    const second = nodes.find((node) => node.id === secondNodeId);
    if (!first || !second || first.id === second.id) return null;
    if (isFrameNode(first) || isFrameNode(second)) return null;
    if (first.type === CanvasNodeType.Config && second.type === CanvasNodeType.Config) return null;
    if (second.type === CanvasNodeType.Config) return { fromNodeId: first.id, toNodeId: second.id };
    if (first.type === CanvasNodeType.Config && firstHandleType === "target") return { fromNodeId: second.id, toNodeId: first.id };
    if (first.type === CanvasNodeType.Config) return { fromNodeId: first.id, toNodeId: second.id };
    if (firstHandleType === "target") return { fromNodeId: second.id, toNodeId: first.id };
    return { fromNodeId: first.id, toNodeId: second.id };
}

export function attachStoryboardConnections(
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    addedConnections: CanvasConnection[],
): { nodes: CanvasNodeData[]; connections: CanvasConnection[] } {
    let nextNodes = nodes;
    let nextConnections = connections;

    for (const connection of addedConnections) {
        const connectionsBeforeAdd = nextConnections;
        if (!nextConnections.some((item) => item.id === connection.id)) {
            nextConnections = [...nextConnections, connection];
        }
        const fromStoryboardHandle = connection.fromHandleId?.startsWith("row:") || connection.fromHandleId === "storyboard:context";
        const toStoryboardHandle = connection.toHandleId?.startsWith("row:") || connection.toHandleId === "storyboard:context";
        const scriptNodeId = fromStoryboardHandle ? connection.fromNodeId : toStoryboardHandle ? connection.toNodeId : null;
        const handleId = fromStoryboardHandle ? connection.fromHandleId : toStoryboardHandle ? connection.toHandleId : undefined;
        const rowId = handleId?.startsWith("row:") ? handleId.slice(4) : null;
        const linkedNodeId = scriptNodeId === connection.fromNodeId ? connection.toNodeId : connection.fromNodeId;
        const linkedNode = nextNodes.find((node) => node.id === linkedNodeId);
        const scriptNode = nextNodes.find((node) => node.id === scriptNodeId && node.type === CanvasNodeType.Script);
        if (!scriptNodeId || !linkedNode || !scriptNode) continue;

        const storyboard = scriptNode.metadata?.storyboard;
        const rows = storyboard?.rows || [];
        const row = rowId ? rows.find((item) => item.id === rowId) : undefined;

        if (row && scriptNodeId === connection.fromNodeId) {
            if (linkedNode.type !== CanvasNodeType.Video && linkedNode.type !== CanvasNodeType.Image) continue;
            const isVideo = linkedNode.type === CanvasNodeType.Video;
            const includeFirstFrame = isVideo && Boolean(linkedNode.metadata?.videoStartFrameNodeId || linkedNode.metadata?.videoEditOperation === "image_to_video");
            const referenceIds = storyboardRowReferenceNodeIds(scriptNode, row, nextNodes, nextConnections, includeFirstFrame, linkedNode.id, linkedNode.type);
            const rawPrompt = isVideo
                ? storyboardRowVideoPrompt(row, storyboardVideoGeneratesAudio(linkedNode.metadata))
                : (row.imageGenerationPrompt || row.plotDescription).trim();
            const composerContent = storyboardComposerContent(rawPrompt, referenceIds, nextNodes);
            const hasCommittedContent = canvasNodeHasCommittedContent(linkedNode);
            const updatedRow: StoryboardRow = {
                ...row,
                imageNodeId: !isVideo ? linkedNode.id : row.imageNodeId,
                videoNodeId: isVideo ? linkedNode.id : row.videoNodeId,
            };
            const updatedScriptNode: CanvasNodeData = {
                ...scriptNode,
                metadata: {
                    ...scriptNode.metadata,
                    storyboard: {
                        rows: rows.map((item) => (item.id === row.id ? updatedRow : item)),
                        visibleColumns: storyboard?.visibleColumns || ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
                        referenceNodeIds: storyboard?.referenceNodeIds || [],
                    },
                },
            };
            nextNodes = nextNodes.map((node) => {
                if (node.id === scriptNode.id) return updatedScriptNode;
                if (node.id !== linkedNode.id) return node;
                if (isVideo) {
                    return {
                        ...node,
                        title: hasCommittedContent && node.title?.trim() ? node.title : `镜头 ${row.shotNumber} · 视频`,
                        metadata: {
                            ...node.metadata,
                            ...(hasCommittedContent ? {} : { prompt: rawPrompt }),
                            composerContent,
                            ...storyboardPromptTemplateMetadata(row, "video"),
                            workflowKind: "shot" as const,
                            workflowTitle: `镜头 ${row.shotNumber} 视频`,
                            shotIndex: row.shotNumber,
                            generationMode: "video" as const,
                            videoEditOperation: node.metadata?.videoEditOperation || "text_to_video",
                            seconds: String(row.durationSeconds),
                        },
                    };
                }
                return {
                    ...node,
                    title: hasCommittedContent && node.title?.trim() ? node.title : `镜头 ${row.shotNumber} · 分镜图`,
                    metadata: {
                        ...node.metadata,
                        ...(hasCommittedContent ? {} : { prompt: rawPrompt }),
                        composerContent,
                        ...storyboardPromptTemplateMetadata(row, "image"),
                        workflowKind: "shot" as const,
                        workflowTitle: `镜头 ${row.shotNumber} 分镜图`,
                        shotIndex: row.shotNumber,
                    },
                };
            });
            nextConnections = reconcileStoryboardTargetConnections(nextConnections, updatedScriptNode, updatedRow, linkedNode.id, referenceIds);
            continue;
        }

        if (row && scriptNodeId === connection.toNodeId) {
            const binding = bindingForConnectedNode(linkedNode);
            const hasBinding = Boolean(binding && (row.assetBindings || []).some((candidate) => candidate.nodeId === linkedNode.id));
            const nextRows = binding && !hasBinding
                ? rows.map((item) => (item.id === row.id ? { ...item, assetBindings: [...(item.assetBindings || []), binding] } : item))
                : rows;
            const synced = syncBoundStoryboardTargetsForRows(scriptNode, rows, nextRows, nextNodes, nextConnections, connectionsBeforeAdd);
            nextNodes = synced.nodes;
            nextConnections = synced.connections;
            continue;
        }

        if (handleId === "storyboard:context") {
            const existingRefIds = storyboard?.referenceNodeIds || [];
            if (existingRefIds.includes(linkedNode.id)) continue;
            nextNodes = nextNodes.map((node) => (node.id !== scriptNode.id ? node : {
                ...node,
                metadata: {
                    ...node.metadata,
                    storyboard: {
                        rows,
                        visibleColumns: storyboard?.visibleColumns || ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
                        referenceNodeIds: [...existingRefIds, linkedNode.id],
                    },
                },
            }));
        }
    }

    return { nodes: nextNodes, connections: nextConnections };
}

export function storyboardRowFromHandle(nodes: CanvasNodeData[], nodeId: string, handleId?: string) {
    if (!handleId?.startsWith("row:")) return undefined;
    return nodes.find((node) => node.id === nodeId && node.type === CanvasNodeType.Script)?.metadata?.storyboard?.rows.find((row) => `row:${row.id}` === handleId);
}

export function expandStoryboardTextMentions(prompt: string, references: CanvasResourceReference[]) {
    let expanded = prompt;
    references.filter((reference) => reference.active && reference.kind === "text" && reference.text?.trim()).forEach((reference) => {
        const replacement = `【项目设定：${reference.title}】\n${reference.text!.trim()}`;
        for (const token of [canvasResourceMentionToken(reference), `@${reference.label}`, reference.nodeId ? canvasNodeMentionToken(reference.nodeId) : ""]) {
            if (!token) continue;
            if (expanded.includes(token)) expanded = expanded.split(token).join(replacement);
        }
    });
    return expanded;
}

function nonStyleStoryboardTextReferences(references: CanvasResourceReference[], nodes: CanvasNodeData[] = []) {
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    return references.filter(
        (reference) =>
            reference.active
            && reference.kind === "text"
            && Boolean(reference.text?.trim())
            && nodeById.get(reference.nodeId)?.metadata?.workflowKind !== "styleboard",
    );
}

export function hasConnectedStoryboardSourceText(references: CanvasResourceReference[], nodes: CanvasNodeData[] = []) {
    return nonStyleStoryboardTextReferences(references, nodes).length > 0;
}

export function composeStoryboardSourcePrompt(prompt: string, references: CanvasResourceReference[], nodes: CanvasNodeData[] = []) {
    const trimmedPrompt = prompt.trim();
    const textReferences = nonStyleStoryboardTextReferences(references, nodes);
    const expandedPrompt = trimmedPrompt ? expandStoryboardTextMentions(trimmedPrompt, textReferences) : "";
    const unmentionedBlocks = textReferences
        .filter((reference) => {
            if (!trimmedPrompt) return true;
            return ![canvasResourceMentionToken(reference), `@${reference.label}`, reference.nodeId ? canvasNodeMentionToken(reference.nodeId) : ""].some(
                (token) => Boolean(token && trimmedPrompt.includes(token)),
            );
        })
        .map((reference) => `【项目设定：${reference.title}】\n${reference.text!.trim()}`);
    if (!expandedPrompt && !unmentionedBlocks.length) return "";
    return [
        ...unmentionedBlocks,
        expandedPrompt || "请根据以上剧情与项目设定，自动拆分为可直接编辑和生成的分镜脚本。",
    ]
        .filter(Boolean)
        .join("\n\n");
}

export function buildCanvasStoryboardExecutionPrompt(input: {
    preparedPrompt: string;
    projectStyle?: { presetId: string; title: string; prompt: string; profileJson?: string };
    characters?: Array<{ assetId: string; versionId: string; name: string; definition: Record<string, unknown> }>;
    canvasAssets?: unknown[];
    shotDurationSeconds?: number;
    shotCount?: number;
}) {
    const requirementParts = ["输出可直接编辑并用于批量生成图片和视频的分镜表。"];
    if (input.shotCount && input.shotCount > 0) {
        requirementParts.push(`镜头总数固定为 ${input.shotCount} 镜（rows 长度必须为 ${input.shotCount}）。`);
    }
    if (input.shotDurationSeconds && input.shotDurationSeconds > 0) {
        requirementParts.push(`单镜时长固定为 ${input.shotDurationSeconds} 秒（每项 durationSeconds 为 ${input.shotDurationSeconds}）。`);
    }
    const sections = [input.preparedPrompt.trim()];
    if (input.projectStyle?.prompt.trim()) {
        sections.push(`【当前项目画风：${input.projectStyle.title}】\n${input.projectStyle.prompt.trim()}`);
    }
    if (input.characters?.length) {
        sections.push(`【当前角色设定】\n${JSON.stringify(input.characters)}`);
    }
    if (input.canvasAssets?.length) {
        sections.push(`【当前画布可用资产（assetBindings 仅可引用真实 nodeId）】\n${JSON.stringify(input.canvasAssets)}`);
    }
    sections.push(storyboardRowsOutputContract(requirementParts.join(" ")));
    return sections.filter(Boolean).join("\n\n");
}

export function getInputSummary(inputs: NodeGenerationInput[]) {
    return {
        textCount: inputs.filter((input) => input.type === "text").length,
        imageCount: inputs.filter((input) => input.type === "image").length,
        videoCount: inputs.filter((input) => input.type === "video").length,
        audioCount: inputs.filter((input) => input.type === "audio").length,
        characterCount: inputs.filter((input) => input.type === "character").length,
    };
}

function clamp(value: number, min: number, max: number) {
    return Math.min(Math.max(value, min), max);
}

export type NodeAlignmentContext = {
    movingBounds: { left: number; top: number; right: number; bottom: number };
    targets: Array<{ x: number[]; y: number[] }>;
};

export function createNodeAlignmentContext(nodes: CanvasNodeData[], initialPositions: Array<{ id: string; x: number; y: number }>): NodeAlignmentContext | null {
    const movingIds = new Set(initialPositions.map((item) => item.id));
    const initialById = new Map(initialPositions.map((item) => [item.id, item]));
    const movingNodes = nodes.filter((node) => movingIds.has(node.id));
    if (!movingNodes.length) return null;
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const left = Math.min(...movingNodes.map((node) => initialById.get(node.id)?.x ?? node.position.x));
    const top = Math.min(...movingNodes.map((node) => initialById.get(node.id)?.y ?? node.position.y));
    const right = Math.max(...movingNodes.map((node) => (initialById.get(node.id)?.x ?? node.position.x) + node.width));
    const bottom = Math.max(...movingNodes.map((node) => (initialById.get(node.id)?.y ?? node.position.y) + node.height));
    const targets = nodes.flatMap((node) => {
        if (movingIds.has(node.id)) return [];
        const batchRoot = node.metadata?.batchRootId ? nodeById.get(node.metadata.batchRootId) : null;
        if (batchRoot && !batchRoot.metadata?.imageBatchExpanded) return [];
        const parent = node.parentId ? nodeById.get(node.parentId) : null;
        if (parent && isFrameNode(parent) && parent.metadata?.frame?.collapsed) return [];
        return [{
            x: [node.position.x, node.position.x + node.width / 2, node.position.x + node.width],
            y: [node.position.y, node.position.y + node.height / 2, node.position.y + node.height],
        }];
    });
    return { movingBounds: { left, top, right, bottom }, targets };
}

export function calculateNodeAlignment(context: NodeAlignmentContext | null, rawOffset: Position, threshold: number) {
    if (!context) return { offset: rawOffset, guides: {} as { vertical?: number; horizontal?: number } };
    const { left, top, right, bottom } = context.movingBounds;
    const movingX = [left + rawOffset.x, (left + right) / 2 + rawOffset.x, right + rawOffset.x];
    const movingY = [top + rawOffset.y, (top + bottom) / 2 + rawOffset.y, bottom + rawOffset.y];
    let bestXDelta: number | undefined;
    let bestXGuide: number | undefined;
    let bestYDelta: number | undefined;
    let bestYGuide: number | undefined;
    context.targets.forEach(({ x: targetsX, y: targetsY }) => {
        movingX.forEach((value, anchorIndex) => {
            const target = targetsX[anchorIndex];
            const delta = target - value;
            if (Math.abs(delta) <= threshold && (bestXDelta === undefined || Math.abs(delta) < Math.abs(bestXDelta))) {
                bestXDelta = delta;
                bestXGuide = target;
            }
        });
        movingY.forEach((value, anchorIndex) => {
            const target = targetsY[anchorIndex];
            const delta = target - value;
            if (Math.abs(delta) <= threshold && (bestYDelta === undefined || Math.abs(delta) < Math.abs(bestYDelta))) {
                bestYDelta = delta;
                bestYGuide = target;
            }
        });
    });
    return {
        offset: { x: rawOffset.x + (bestXDelta || 0), y: rawOffset.y + (bestYDelta || 0) },
        guides: { vertical: bestXGuide, horizontal: bestYGuide },
    };
}


export function isHiddenBatchChild(node: CanvasNodeData, nodes: CanvasNodeData[], collapsingBatchIds?: Set<string>) {
    const rootId = node.metadata?.batchRootId;
    if (!rootId) return false;
    const root = nodes.find((item) => item.id === rootId);
    if (root && collapsingBatchIds?.has(rootId)) return false;
    return Boolean(root && !root.metadata?.imageBatchExpanded);
}

export function sameStringSet(left: Set<string>, right: Set<string>) {
    if (left.size !== right.size) return false;
    for (const value of left) if (!right.has(value)) return false;
    return true;
}

const NON_SEMANTIC_METADATA_KEYS = new Set<string>(TRANSIENT_TASK_TELEMETRY_KEYS);

function sameSemanticMetadata(left: CanvasNodeData["metadata"], right: CanvasNodeData["metadata"]) {
    if (left === right) return true;
    if (!left || !right) return false;
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
    for (const key of keys) {
        if (NON_SEMANTIC_METADATA_KEYS.has(key)) continue;
        if (!Object.is(leftRecord[key], rightRecord[key])) return false;
    }
    return true;
}

export function sameNodeSemanticData(left: CanvasNodeData, right: CanvasNodeData) {
    return (
        left.id === right.id &&
        left.type === right.type &&
        left.title === right.title &&
        left.parentId === right.parentId &&
        left.width === right.width &&
        left.height === right.height &&
        sameSemanticMetadata(left.metadata, right.metadata)
    );
}

export function applyBatchPrimaryImage(root: CanvasNodeData, primary: CanvasNodeData): CanvasNodeData {
    // 主图是根节点对媒体的完整代理；可选字段也必须显式覆盖，避免残留上一张图的存储身份。
    const nextMetadata: NonNullable<CanvasNodeData["metadata"]> = {
        ...root.metadata,
        primaryImageId: primary.id,
        content: primary.metadata?.content,
        storageKey: primary.metadata?.storageKey,
        status: primary.metadata?.status,
        naturalWidth: primary.metadata?.naturalWidth,
        naturalHeight: primary.metadata?.naturalHeight,
        bytes: primary.metadata?.bytes,
        mimeType: primary.metadata?.mimeType,
        errorDetails: primary.metadata?.errorDetails,
        generationErrorCode: primary.metadata?.generationErrorCode,
        failedPromptFingerprint: primary.metadata?.failedPromptFingerprint,
        freeResize: primary.metadata?.freeResize,
    };
    const nextRoot: CanvasNodeData = {
        ...root,
        width: primary.width,
        height: primary.height,
        metadata: nextMetadata,
    };
    const primaryResourceId = canvasNodeResourceId(primary);
    const rootResourceId = canvasNodeResourceId(nextRoot);
    if (primary.metadata?.assetId && primaryResourceId && rootResourceId && primaryResourceId === rootResourceId) {
        nextMetadata.assetId = primary.metadata.assetId;
    } else {
        delete nextMetadata.assetId;
    }
    return nextRoot;
}

export function removeCanvasNodes(nodes: CanvasNodeData[], requestedIds: Set<string>) {
    const removedIds = new Set(requestedIds);
    // A workflow is one owned graph. Ordinary frames still detach their contents.
    const workflowFrames = new Set(nodes.filter(node => node.type === CanvasNodeType.Workflow
        || nodes.some(child => child.parentId === node.id && child.metadata?.reusableWorkflow)).map(node => node.id));
    for (const node of nodes) {
        if (removedIds.has(node.id) && node.metadata?.reusableWorkflow && node.parentId && workflowFrames.has(node.parentId)) removedIds.add(node.parentId);
    }
    const ownedIds = new Set([...removedIds].filter(id => workflowFrames.has(id)));
    let expanded = true;
    while (expanded) {
        const previousSize = removedIds.size + ownedIds.size;
        for (const node of nodes) {
            if (removedIds.has(node.id)) node.metadata?.batchChildIds?.forEach(id => removedIds.add(id));
            if (node.parentId && ownedIds.has(node.parentId)) { removedIds.add(node.id); ownedIds.add(node.id); }
        }
        expanded = previousSize !== removedIds.size + ownedIds.size;
    }
    const remainingNodes = nodes.filter((node) => !removedIds.has(node.id));
    const nextNodes = remainingNodes.map((node) => {
        const detached = node.parentId && removedIds.has(node.parentId) ? { ...node, parentId: undefined } : node;
        const storyboard = detached.metadata?.storyboard;
        const cleaned = storyboard
            ? {
                  ...detached,
                  metadata: {
                      ...detached.metadata,
                      storyboard: {
                          ...storyboard,
                          referenceNodeIds: storyboard.referenceNodeIds.filter((id) => !removedIds.has(id)),
                          rows: storyboard.rows.map((row) => ({
                              ...row,
                              assetBindings: (row.assetBindings || []).filter((binding) => !removedIds.has(binding.nodeId)),
                              imageNodeId: row.imageNodeId && !removedIds.has(row.imageNodeId) ? row.imageNodeId : undefined,
                              videoNodeId: row.videoNodeId && !removedIds.has(row.videoNodeId) ? row.videoNodeId : undefined,
                          })),
                      },
                  },
              }
            : detached;
        const childIds = cleaned.metadata?.batchChildIds?.filter((childId) => !removedIds.has(childId));
        if (!cleaned.metadata?.isBatchRoot || childIds?.length === cleaned.metadata.batchChildIds?.length) return cleaned;
        const primaryImageId = childIds?.includes(cleaned.metadata.primaryImageId || "") ? cleaned.metadata.primaryImageId : childIds?.[0];
        const primaryNode = remainingNodes.find((item) => item.id === primaryImageId);
        const batchRoot = { ...cleaned, metadata: { ...cleaned.metadata, batchChildIds: childIds, primaryImageId } };
        return primaryNode ? applyBatchPrimaryImage(batchRoot, primaryNode) : batchRoot;
    });
    return { removedIds, nodes: nextNodes };
}

export function buildAngleLabel(params: CanvasImageAngleParams) {
    const horizontal = params.horizontalAngle === 0 ? "正面视角" : params.horizontalAngle > 0 ? `向右旋转 ${params.horizontalAngle} 度` : `向左旋转 ${Math.abs(params.horizontalAngle)} 度`;
    const pitch = params.pitchAngle === 0 ? "水平视角" : params.pitchAngle > 0 ? `俯视 ${params.pitchAngle} 度` : `仰视 ${Math.abs(params.pitchAngle)} 度`;
    return `AI 多角度：${horizontal}，${pitch}，镜头距离 ${params.cameraDistance.toFixed(1)}，${params.wideAngle ? "广角" : "标准"}镜头`;
}

export function buildAnglePrompt(params: CanvasImageAngleParams) {
    return `基于参考图重新生成同一主体的新视角，保持主体、颜色、材质和画面风格一致，不要只做透视变形。${buildAngleLabel(params)}。`;
}
