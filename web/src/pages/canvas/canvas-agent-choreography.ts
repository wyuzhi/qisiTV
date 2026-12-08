import { audioVoiceLabel } from "@/lib/audio-generation";
import { hasMediaResource, isCanvasMediaNode } from "@/lib/canvas/canvas-node-semantics";
import { getCanvasNodesBounds } from "@/lib/canvas/canvas-viewport";
import type { CanvasAgentActivity } from "@/services/canvas-external-writes";
import { modelOptionName } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type AgentBeatAction = "create" | "edit" | "connect" | "inspect" | "propose";

export type AgentCameraBeat = {
    nodeIds: string[];
    edgeIds: string[];
    actorLabel: string;
    action: AgentBeatAction;
    badge: string;
    hudText: string;
    durationMs: number;
    dwellMs: number;
    padding: number;
    maxScale: number;
    arc: boolean;
    forceCamera: boolean;
    popIn?: boolean;
    overview?: boolean;
};

export type AgentCursorTarget = {
    x: number;
    y: number;
    action: AgentBeatAction;
};

export type AgentStageSpotlight = {
    beatKey: string;
    focusNodeIds: string[];
    edgeIds: string[];
    spotlightActive: boolean;
    overview: boolean;
    actorLabel: string;
    badge: string;
    action: AgentBeatAction;
};

export type AgentPromptPreview = {
    placement: "inline-draft" | "below-media";
    eyebrow: string;
    promptText: string;
    chips: string[];
};

export type AgentSpotlightRenderState = {
    promptNode: CanvasNodeData | null;
    promptPreview: AgentPromptPreview | null;
    cursorTarget: AgentCursorTarget | null;
    parentFrameIds: string[];
};

const ANCHOR_TITLE_RE = /定妆|三视图|四视图|角色|人物|设定|锚点|风格|基准|圣经|视觉/;
const MAX_CLOSEUP_STATIONS = 5;
const MAX_EDIT_STATIONS = 3;
const MAX_EDGES_PER_BEAT = 14;

export function activityBadgeLabel(activity: Pick<CanvasAgentActivity, "phase" | "createdNodeIds">): string {
    if (activity.phase === "inspect") return "助手查看中";
    if (activity.phase === "propose") return "准备生成";
    if (activity.createdNodeIds && activity.createdNodeIds.length > 0) return "助手新建";
    return "助手编辑中";
}

export function formatAgentActivityText(
    activity: Pick<CanvasAgentActivity, "clientLabel" | "summary" | "phase" | "focusNodeIds">,
    nodes: readonly Pick<CanvasNodeData, "id" | "title">[] = [],
): string {
    const actor = activity.clientLabel?.trim() || "创作助手";
    const summary = activity.summary?.trim() || "处理画布";
    if (activity.phase === "inspect" && activity.focusNodeIds?.length) {
        const titles = activity.focusNodeIds
            .map((id) => nodes.find((node) => node.id === id)?.title?.trim())
            .filter((title): title is string => Boolean(title));
        if (titles.length === 1) return `${actor} · 查看「${titles[0]}」`;
        if (titles.length > 1) return `${actor} · 查看 ${titles[0]} 等 ${titles.length} 个节点`;
    }
    return `${actor} · ${summary}`;
}

function sortSpatial(list: CanvasNodeData[]): CanvasNodeData[] {
    return [...list].sort((a, b) => {
        const rowDiff = Math.round(a.position.y / 140) - Math.round(b.position.y / 140);
        if (rowDiff !== 0) return rowDiff;
        if (Math.abs(a.position.x - b.position.x) > 40) return a.position.x - b.position.x;
        return a.position.y - b.position.y;
    });
}

function collectBeatEdges(
    beatNodeIds: readonly string[],
    connections: readonly CanvasConnection[],
    batchIds: ReadonlySet<string>,
    extraEdgeIds?: readonly string[],
): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (id: string) => {
        const trimmed = id.trim();
        if (!trimmed || seen.has(trimmed)) return;
        seen.add(trimmed);
        out.push(trimmed);
    };
    if (extraEdgeIds?.length) {
        for (const id of extraEdgeIds) push(id);
    }
    if (!beatNodeIds.length || !connections.length) return out.slice(0, MAX_EDGES_PER_BEAT);
    const focus = new Set(beatNodeIds);
    const internal: string[] = [];
    const batchTouch: string[] = [];
    const externalTouch: string[] = [];
    for (const conn of connections) {
        const fromIn = focus.has(conn.fromNodeId);
        const toIn = focus.has(conn.toNodeId);
        if (!fromIn && !toIn) continue;
        if (fromIn && toIn) {
            internal.push(conn.id);
        } else if ((fromIn && batchIds.has(conn.toNodeId)) || (toIn && batchIds.has(conn.fromNodeId))) {
            batchTouch.push(conn.id);
        } else {
            externalTouch.push(conn.id);
        }
    }
    for (const id of [...internal, ...batchTouch, ...externalTouch]) push(id);
    return out.slice(0, MAX_EDGES_PER_BEAT);
}

function formatStationTitle(station: readonly CanvasNodeData[]): string {
    const titles = station.map((n) => n.title?.trim()).filter((t): t is string => Boolean(t));
    if (titles.length === 0) return "节点";
    if (titles.length === 1) return `「${titles[0]}」`;
    if (titles.length === 2) return `「${titles[0]}」→「${titles[1]}」`;
    return `「${titles[0]}」等 ${titles.length} 个节点`;
}

/**
 * 将一批节点按真实创作拓扑顺序组织成「导演镜头站点」：
 * 脚本/文本 → 角色三视图与场景设定锚点 → 按连线成对的「首帧图 → 视频」镜组 → 其余独立媒体 → 成组音频/BGM。
 */
function buildDirectorStations(
    targets: readonly CanvasNodeData[],
    connections: readonly CanvasConnection[],
): CanvasNodeData[][] {
    const byId = new Map(targets.map((n) => [n.id, n]));
    const visited = new Set<string>();
    const stations: CanvasNodeData[][] = [];

    const outEdges = new Map<string, CanvasConnection[]>();
    for (const conn of connections) {
        if (!byId.has(conn.fromNodeId) || !byId.has(conn.toNodeId)) continue;
        const list = outEdges.get(conn.fromNodeId) || [];
        list.push(conn);
        outEdges.set(conn.fromNodeId, list);
    }

    // 1. 脚本 / 文本 / 设定文档节点最先亮相
    const scripts = sortSpatial(
        targets.filter((n) => n.type === CanvasNodeType.Script || n.type === CanvasNodeType.Text || n.type === CanvasNodeType.Markdown),
    );
    for (const node of scripts) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        stations.push([node]);
    }

    // 2. 视觉锚点图（被其他图片节点引用，或标题命中定妆/三视图/角色/风格锚点）
    const anchors = sortSpatial(
        targets.filter((n) => {
            if (visited.has(n.id) || n.type !== CanvasNodeType.Image) return false;
            const feedsOtherImage = (outEdges.get(n.id) || []).some((e) => byId.get(e.toNodeId)?.type === CanvasNodeType.Image);
            return feedsOtherImage || ANCHOR_TITLE_RE.test(n.title || "");
        }),
    );
    for (const node of anchors) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        stations.push([node]);
    }

    // 3. 图片 → 视频 镜组（如 镜1首帧 + 镜1视频 一拍联动展示）
    const remainingImages = sortSpatial(targets.filter((n) => !visited.has(n.id) && n.type === CanvasNodeType.Image));
    for (const img of remainingImages) {
        if (visited.has(img.id)) continue;
        visited.add(img.id);
        const linkedVideo = (outEdges.get(img.id) || [])
            .map((e) => byId.get(e.toNodeId))
            .find((candidate): candidate is CanvasNodeData => Boolean(candidate && candidate.type === CanvasNodeType.Video && !visited.has(candidate.id)));
        if (linkedVideo) {
            visited.add(linkedVideo.id);
            stations.push([img, linkedVideo]);
        } else {
            stations.push([img]);
        }
    }

    // 4. 其余视频 / 成果节点
    const remainingVideos = sortSpatial(targets.filter((n) => !visited.has(n.id) && n.type === CanvasNodeType.Video));
    for (const video of remainingVideos) {
        if (visited.has(video.id)) continue;
        visited.add(video.id);
        stations.push([video]);
    }

    // 5. 音频 / 旁白 / BGM 节点每 2–3 个编为一组，避免 8 条音频逐一急促闪跳
    const remainingAudio = sortSpatial(targets.filter((n) => !visited.has(n.id) && n.type === CanvasNodeType.Audio));
    const audioGroupSize = remainingAudio.length > 4 ? 3 : 2;
    for (let i = 0; i < remainingAudio.length; i += audioGroupSize) {
        const group = remainingAudio.slice(i, i + audioGroupSize);
        group.forEach((n) => visited.add(n.id));
        if (group.length) stations.push(group);
    }

    // 6. 兜底其余任意类型节点
    const leftovers = sortSpatial(targets.filter((n) => !visited.has(n.id)));
    for (const node of leftovers) {
        visited.add(node.id);
        stations.push([node]);
    }

    return stations;
}

function selectPacedStations(stations: CanvasNodeData[][], maxStations: number): CanvasNodeData[][] {
    if (stations.length <= maxStations) return stations;
    if (maxStations <= 2) return [stations[0], stations[stations.length - 1]];
    // 保留前 (maxStations - 1) 站展示逐镜节奏 + 最后 1 站收尾。
    return [...stations.slice(0, maxStations - 1), stations[stations.length - 1]];
}

/**
 * 把后端广播的单次 Agent 活动编排成有节奏的电影感跟拍镜头队列（零额外模型 token）：
 * - 批量新建：脚本 → 视觉锚点 → 逐镜「首帧→视频」跳拍 → 优雅拉远全景总览
 * - 批量配置：头/中/尾站点巡览 → 全景收束
 * - 报价确认：全景俯瞰所有待生成节点与连线
 * - 单镜查看/新建/修改：平滑弧线推近特写 + 点亮上下游连线流光
 */
export function buildAgentCameraBeats(
    activity: CanvasAgentActivity,
    nodes: readonly CanvasNodeData[],
    connections: readonly CanvasConnection[] = [],
): AgentCameraBeat[] {
    const focusIds = activity.focusNodeIds || [];
    if (focusIds.length === 0) return [];
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const targets = focusIds
        .map((id) => nodeById.get(id))
        .filter((node): node is CanvasNodeData => Boolean(node));
    if (targets.length === 0) return [];

    const allTargetIds = targets.map((n) => n.id);
    const batchIdSet = new Set(allTargetIds);
    const actor = activity.clientLabel?.trim() || "创作助手";
    const badge = activityBadgeLabel(activity);

    // 1. 报价确认：拉远全景俯瞰全部提案节点与连线
    if (activity.phase === "propose") {
        return [
            {
                nodeIds: allTargetIds,
                edgeIds: collectBeatEdges(allTargetIds, connections, batchIdSet),
                actorLabel: actor,
                action: "propose",
                badge,
                hudText: formatAgentActivityText(activity, nodes),
                durationMs: 740,
                dwellMs: 1400,
                padding: 118,
                maxScale: 0.78,
                arc: true,
                forceCamera: true,
                overview: true,
            },
        ];
    }

    // 2. 批量新建（≥2 节点）：分站逐拍推进 + 末拍全景拉远
    const isMultiCreate = (activity.createdNodeIds?.length || 0) >= 2 && targets.length >= 2;
    if (isMultiCreate) {
        const stations = selectPacedStations(buildDirectorStations(targets, connections), MAX_CLOSEUP_STATIONS);
        const totalSteps = stations.length + 1;
        const beats: AgentCameraBeat[] = stations.map((station, idx) => {
            const ids = station.map((n) => n.id);
            const hasPair = station.length >= 2;
            return {
                nodeIds: ids,
                edgeIds: collectBeatEdges(ids, connections, batchIdSet),
                actorLabel: actor,
                action: "create",
                badge: "助手新建",
                hudText: `${actor} · 搭建${formatStationTitle(station)}（${idx + 1}/${totalSteps}）`,
                durationMs: idx === 0 ? 580 : 540,
                dwellMs: hasPair ? 1180 : 1080,
                padding: hasPair ? 124 : 136,
                maxScale: hasPair ? 0.88 : 0.96,
                arc: true,
                forceCamera: true,
                popIn: true,
            };
        });
        beats.push({
            nodeIds: allTargetIds,
            edgeIds: collectBeatEdges(allTargetIds, connections, batchIdSet, activity.createdEdgeIds),
            actorLabel: actor,
            action: "create",
            badge: "助手新建",
            hudText: `${actor} · 全景总览（共 ${targets.length} 个新节点）`,
            durationMs: 760,
            dwellMs: 1200,
            padding: 108,
            maxScale: 0.74,
            arc: true,
            forceCamera: true,
            overview: true,
        });
        return beats;
    }

    // 3. 批量修改/配置（≥3 节点）：巡览代表站点 + 全景收束
    const isMultiEdit = activity.phase === "write" && targets.length >= 3;
    if (isMultiEdit) {
        const allStations = buildDirectorStations(targets, connections);
        const picked = allStations.length <= MAX_EDIT_STATIONS
            ? allStations
            : [allStations[0], allStations[Math.floor(allStations.length / 2)], allStations[allStations.length - 1]];
        const beats: AgentCameraBeat[] = picked.map((station, idx) => {
            const ids = station.map((n) => n.id);
            return {
                nodeIds: ids,
                edgeIds: collectBeatEdges(ids, connections, batchIdSet),
                actorLabel: actor,
                action: "edit",
                badge,
                hudText: `${actor} · 调整${formatStationTitle(station)}（${idx + 1}/${picked.length}）`,
                durationMs: 520,
                dwellMs: 1040,
                padding: 128,
                maxScale: 0.9,
                arc: true,
                forceCamera: true,
            };
        });
        beats.push({
            nodeIds: allTargetIds,
            edgeIds: collectBeatEdges(allTargetIds, connections, batchIdSet, activity.createdEdgeIds),
            actorLabel: actor,
            action: "edit",
            badge,
            hudText: formatAgentActivityText(activity, nodes),
            durationMs: 680,
            dwellMs: 1000,
            padding: 112,
            maxScale: 0.78,
            arc: true,
            forceCamera: true,
            overview: true,
        });
        return beats;
    }

    // 4. 单节点或双节点特写（查看 / 审片 / 精修 / 单个锚点图或成片节点新建）
    const isCreated = (activity.createdNodeIds?.length || 0) > 0;
    const isConnectOnly = !isCreated && (activity.createdEdgeIds?.length || 0) > 0;
    const action: AgentBeatAction =
        activity.phase === "inspect"
            ? "inspect"
            : isCreated
              ? "create"
              : isConnectOnly
                ? "connect"
                : "edit";
    return [
        {
            nodeIds: allTargetIds,
            edgeIds: collectBeatEdges(allTargetIds, connections, batchIdSet, activity.createdEdgeIds),
            actorLabel: actor,
            action,
            badge,
            hudText: formatAgentActivityText(activity, nodes),
            durationMs: 580,
            dwellMs: 1140,
            padding: 132,
            maxScale: targets.length === 1 ? 0.98 : 0.9,
            arc: true,
            forceCamera: isCreated || activity.phase === "inspect",
            popIn: isCreated,
        },
    ];
}

const OPAQUE_VOICE_ID_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+){1,}$/i;

function formatVoiceChip(rawVoice: string, rawModel: string): string {
    const trimmed = rawVoice.trim();
    if (!trimmed) return "";
    const resolved = audioVoiceLabel(trimmed, rawModel).trim();
    if (!resolved) return "";
    // 若仍为未映射的上游技术音色 ID（如 zh_female_xxx / male-qn-xxx），不外露内部标识。
    if (resolved === trimmed && OPAQUE_VOICE_ID_RE.test(resolved)) return "";
    return `音色 ${resolved}`;
}

function sanitizePromptMentions(
    raw: string,
    nodeById: ReadonlyMap<string, CanvasNodeData>,
): string {
    return raw
        .replace(/@\[node:([^\]]+)\]/g, (_full, nodeId: string) => {
            const title = nodeById.get(nodeId.trim())?.title?.trim();
            return title ? `@${title}` : "@参考素材";
        })
        .replace(/@\[skill:([^\]]+)\]/g, "@技能")
        .replace(/@\[(?:asset|resource):([^\]]+)\]/g, "@参考素材")
        .replace(/@\[[a-z_-]+:[^\]]+\]/gi, "@参考")
        .replace(/\s+/g, " ")
        .trim();
}

export function extractAgentPromptPreview(
    node: CanvasNodeData | null | undefined,
    nodeById: ReadonlyMap<string, CanvasNodeData>,
    connections: readonly CanvasConnection[] = [],
    action: AgentBeatAction = "edit",
    resolveModelLabel?: (rawModel: string) => string,
): AgentPromptPreview | null {
    if (!node || !isCanvasMediaNode(node)) return null;
    const rawPrompt = String(node.metadata?.composerContent ?? node.metadata?.prompt ?? "").trim();
    const promptText = sanitizePromptMentions(rawPrompt, nodeById);
    const chips: string[] = [];
    const rawModel = typeof node.metadata?.model === "string" ? node.metadata.model.trim() : "";
    const modelChip = rawModel
        ? (resolveModelLabel ? resolveModelLabel(rawModel) : modelOptionName(rawModel)).trim()
        : "";
    if (modelChip) chips.push(modelChip);

    const ratioOrSize = String(node.metadata?.size || "").trim();
    if (ratioOrSize) chips.push(ratioOrSize);

    const vquality = String(node.metadata?.vquality || "").trim();
    const duration = String(node.metadata?.seconds || "").trim();
    if (vquality && duration) chips.push(`${vquality} · ${duration.endsWith("s") ? duration : `${duration}s`}`);
    else if (vquality) chips.push(vquality);
    else if (duration) chips.push(duration.endsWith("s") ? duration : `${duration}s`);

    const expansion = String(node.metadata?.videoH3Options?.prompt_expansion_mode || "").trim();
    const seedreamOptimize = String(node.metadata?.seedreamOptimize || "").trim();
    if (
        ((expansion && expansion !== "disabled") || (seedreamOptimize && seedreamOptimize !== "off")) &&
        chips.length < 4
    ) {
        chips.push("提示词增强");
    }

    const genAudio = String(node.metadata?.generateAudio || "").trim().toLowerCase();
    if (genAudio === "true" && chips.length < 4) chips.push("含原声");

    const voiceChip = formatVoiceChip(String(node.metadata?.audioVoice || ""), rawModel);
    if (voiceChip && chips.length < 4) chips.push(voiceChip);

    const hasPromptOrConfig = Boolean(promptText || chips.length > 0);
    const incomingRefs = connections.filter((conn) => conn.toNodeId === node.id).length;
    if (incomingRefs > 0 && chips.length < 4 && (hasPromptOrConfig || action === "connect")) {
        chips.push(`${incomingRefs} 个连线参考`);
    }

    if (!promptText && chips.length === 0) return null;

    const hasMedia = hasMediaResource(node);
    const busyOrStructuredCard =
        node.metadata?.status === "loading"
        || node.metadata?.status === "error"
        || Boolean(node.metadata?.isBatchRoot);
    const placement: "inline-draft" | "below-media" =
        hasMedia || busyOrStructuredCard || node.type === CanvasNodeType.Audio || node.height < 180
            ? "below-media"
            : "inline-draft";
    const eyebrow =
        action === "create"
            ? "写入提示词"
            : action === "inspect"
              ? "查看提示词与参数"
              : action === "connect"
                ? "连线参考更新"
                : "更新提示词与参数";

    return {
        placement,
        eyebrow,
        promptText,
        chips: chips.slice(0, 4),
    };
}

export function createAgentBeatSpotlight(
    beat: AgentCameraBeat,
    beatKey: string,
): AgentStageSpotlight {
    const focusNodeIds = beat.nodeIds.filter((id) => Boolean(id.trim()));
    return {
        beatKey,
        focusNodeIds,
        edgeIds: beat.edgeIds,
        spotlightActive: !beat.overview && focusNodeIds.length > 0,
        overview: Boolean(beat.overview),
        actorLabel: beat.actorLabel,
        badge: beat.badge,
        action: beat.action,
    };
}

/**
 * 基于实时 nodeById 与 connections 派生提示词预览、光标世界坐标和父画板 ID，
 * 确保画布在 SSE 到达后异步刷新写入 prompt/model 时立即响应该节点最新内容。
 */
export function resolveAgentSpotlightRenderState(
    spotlight: AgentStageSpotlight | null,
    nodeById: ReadonlyMap<string, CanvasNodeData>,
    connections: readonly CanvasConnection[],
    options: {
        suppressedPromptNodeId?: string | null;
        resolveModelLabel?: (rawModel: string) => string;
    } = {},
): AgentSpotlightRenderState {
    if (!spotlight) {
        return { promptNode: null, promptPreview: null, cursorTarget: null, parentFrameIds: [] };
    }
    const beatNodes = spotlight.focusNodeIds
        .map((id) => nodeById.get(id))
        .filter((node): node is CanvasNodeData => Boolean(node));
    const parentFrameIds: string[] = [];
    for (const node of beatNodes) {
        const parentId = node.parentId?.trim();
        if (parentId && !parentFrameIds.includes(parentId)) {
            parentFrameIds.push(parentId);
        }
    }

    let promptNode: CanvasNodeData | null = null;
    let promptPreview: AgentPromptPreview | null = null;
    if (spotlight.spotlightActive) {
        for (const candidate of beatNodes) {
            if (options.suppressedPromptNodeId && candidate.id === options.suppressedPromptNodeId) {
                continue;
            }
            const preview = extractAgentPromptPreview(
                candidate,
                nodeById,
                connections,
                spotlight.action,
                options.resolveModelLabel,
            );
            if (preview) {
                promptNode = candidate;
                promptPreview = preview;
                break;
            }
        }
    }

    let cursorTarget: AgentCursorTarget | null = null;
    if (beatNodes.length > 0) {
        if (spotlight.overview) {
            const bounds = getCanvasNodesBounds(beatNodes);
            if (bounds) {
                cursorTarget = {
                    x: bounds.right + 26,
                    y: bounds.bottom - 18,
                    action: spotlight.action,
                };
            }
        } else {
            const primary = promptNode || beatNodes[0];
            const beatEdgeSet = new Set(spotlight.edgeIds);
            const hasIncomingEdge = connections.some(
                (conn) => beatEdgeSet.has(conn.id) && conn.toNodeId === primary.id,
            );
            if (hasIncomingEdge && (spotlight.action === "connect" || spotlight.action === "create")) {
                cursorTarget = {
                    x: primary.position.x + Math.min(44, primary.width * 0.14),
                    y: primary.position.y + Math.min(46, primary.height * 0.22),
                    action: spotlight.action,
                };
            } else {
                cursorTarget = {
                    x: primary.position.x + primary.width - Math.min(48, primary.width * 0.16),
                    y: primary.position.y + Math.min(44, primary.height * 0.22),
                    action: spotlight.action,
                };
            }
        }
    }

    return { promptNode, promptPreview, cursorTarget, parentFrameIds };
}
