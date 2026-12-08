// 纯逻辑微短剧合规准入与制作工艺引擎（零 DOM 依赖，可独立单测）。
// 严格区分：
//   1. 合规准入单（仅依据官方公开规定：广电 16 号令、微信 12-01 新规、AI 合成内容标识办法）
//   2. 制作工艺单（主体卡版本一致、创作设定集定稿、7 类镜头缺陷原因码）
// 原则：永不硬拦截用户导出（剪映式提醒 + 一键修复 + 忽略继续导出）；永不虚构“已达红果 S 级”等非官方评级。

import {
  DISCLAIMER_TEXT,
  SHOT_FAILURE_REASONS,
  buildComplianceDeliveryReportMarkdown,
  buildHongguo13ItemDraft as buildHongguo13ItemDraftBase,
  buildProofVideoTimeline,
  extractResourceIdFromStorageKey,
  extractResourceIdFromUrl,
  formatDurationClock,
} from "./delivery-builders.js";

export {
  DISCLAIMER_TEXT,
  SHOT_FAILURE_REASONS,
  buildComplianceDeliveryReportMarkdown,
  buildProofVideoTimeline,
  extractResourceIdFromStorageKey,
  extractResourceIdFromUrl,
  formatDurationClock,
};

export const PLATFORM_PRESETS = [
  {
    id: "wechat-drama",
    label: "微信短剧 12-01",
    shortLabel: "微信短剧",
    minDurationMs: 60_000,
    maxDurationMs: 1_200_000,
    preferVertical: true,
    requireProofVideo: true,
    ruleBasis: "微信短剧 12-01 AI 新规（单集 ≥60 秒、须提交 AI 制作过程证明视频与显著 AI 标识）",
  },
  {
    id: "hongguo-douyin",
    label: "红果 / 抖音微短剧",
    shortLabel: "红果/抖音",
    minDurationMs: 30_000,
    maxDurationMs: 1_200_000,
    preferVertical: true,
    requireProofVideo: false,
    ruleBasis: "红果/抖音微短剧投稿与广电 16 号令（竖屏完整剧集、13 项投稿信息、显著 AI 标识）",
  },
  {
    id: "wechat-channels",
    label: "微信视频号",
    shortLabel: "视频号",
    minDurationMs: 5_000,
    maxDurationMs: 1_800_000,
    preferVertical: true,
    requireProofVideo: false,
    ruleBasis: "微信视频号规范（≥5 秒、反低质非原创/搬运自证、AI 合成内容标识）",
  },
  {
    id: "nrta-general",
    label: "广电 16 号令通用",
    shortLabel: "广电通用",
    minDurationMs: 15_000,
    maxDurationMs: 1_200_000,
    preferVertical: false,
    requireProofVideo: false,
    ruleBasis: "广电总局第 16 号令（单集 <20 分钟、三档投资分类审核、去低质同质化与显式 AI 标识）",
  },
];

const REDLINE_PATTERNS = [
  { label: "涉暴力血腥", re: /(血肉模糊|砍头|分尸|凌虐|虐杀|自残|教唆自杀)/u },
  { label: "涉赌博诈骗", re: /(赌球|网络赌博|六合彩|套现诈骗|裸贷)/u },
  { label: "涉低俗色情", re: /(色情交易|裸聊|约炮|低俗擦边)/u },
  { label: "涉未成年人不良引导", re: /(校园霸凌致残|未成年抽烟喝酒|诱导未成年充值)/u },
];

const HOMOGENIZED_TROPE_PATTERNS = [
  { label: "霸总套路", re: /(霸道总裁|冷面霸总|百亿霸总|总裁强宠)/u },
  { label: "无脑重生/逆袭", re: /(重生归来打脸|废柴逆袭首富|战神归来|龙王赘婿)/u },
  { label: "极端炫富/标题党", re: /(十亿打赏|跪地求饶|狗改不了吃|全网震惊)/u },
  { label: "高频换皮标签", re: /(甜宠契约|闪婚豪门|穿越成王妃)/u },
];

export function getPlatformPreset(platformId) {
  return PLATFORM_PRESETS.find((item) => item.id === platformId) || PLATFORM_PRESETS[0];
}

export function parseEntityVersionNum(version, versionId) {
  if (typeof version === "number" && Number.isFinite(version) && version >= 1) return Math.floor(version);
  const cleaned = String(versionId || "").trim().replace(/^v/i, "");
  if (/^\d+$/.test(cleaned)) {
    const parsed = Number.parseInt(cleaned, 10);
    if (parsed >= 1 && parsed <= 1_000_000) return parsed;
  }
  return 1;
}

export function collectCanvasVideos(canvasDoc) {
  const nodes = Array.isArray(canvasDoc?.nodes) ? canvasDoc.nodes : [];
  return nodes
    .filter((node) => node && node.type === "video" && (node.metadata?.storageKey || node.metadata?.content))
    .map((node) => {
      const meta = node.metadata || {};
      const storageKey = String(meta.storageKey || "").trim();
      const contentUrl = String(meta.content || "").trim();
      const hasDerivedAiLabel = meta.derivedKind === "video_label" || meta.videoEditOperation === "add_label";
      const aiLabelText = String(meta.labelText || meta.videoLabelText || meta.aiLabelText || "").trim();
      return {
        id: node.id,
        title: node.title || "未命名视频",
        storageKey,
        contentUrl,
        resourceId: extractResourceIdFromStorageKey(storageKey) || extractResourceIdFromUrl(contentUrl),
        durationMs: Number(meta.durationMs || 0),
        // 只读取视频像素分辨率，绝不用画布 UI 卡片宽高（node.width/node.height）充数。
        width: Number(meta.naturalWidth || meta.videoWidth || meta.width || 0),
        height: Number(meta.naturalHeight || meta.videoHeight || meta.height || 0),
        hasAudio: typeof meta.hasAudio === "boolean" ? meta.hasAudio : undefined,
        derivedKind: String(meta.derivedKind || ""),
        hasDerivedAiLabel,
        aiLabelText,
        model: String(meta.model || ""),
        prompt: String(meta.prompt || ""),
        boundEntityVersions: Array.isArray(meta.boundEntityVersions) ? meta.boundEntityVersions : [],
        raw: node,
      };
    });
}

export function collectCanvasTextSnippets(canvasDoc, bible) {
  const snippets = [];
  const nodes = Array.isArray(canvasDoc?.nodes) ? canvasDoc.nodes : [];
  for (const node of nodes) {
    if (!node) continue;
    const meta = node.metadata || {};
    if ((node.type === "text" || node.type === "script" || node.type === "markdown") && meta.workflowKind !== "character") {
      const text = String(meta.content || meta.prompt || meta.text || "").trim();
      if (text) snippets.push({ nodeId: node.id, title: node.title || "文本/剧本节点", text });
    }
    // 扫描真实分镜表节点（metadata.storyboard.rows）中的台词、剧情与画面描述。
    if (Array.isArray(meta.storyboard?.rows) && meta.storyboard.rows.length) {
      meta.storyboard.rows.forEach((row, idx) => {
        if (!row || typeof row !== "object") return;
        const rowText = [
          row.dialogue,
          row.plotDescription,
          row.visualPrompt,
          row.action,
          row.mustHave,
          row.narration,
          row.subtitle,
          row.notes,
        ]
          .filter((v) => typeof v === "string" && v.trim())
          .join(" ");
        if (rowText.trim()) {
          const shotLabel = row.shotNumber ? `第${row.shotNumber}镜` : `第${idx + 1}行`;
          snippets.push({
            nodeId: node.id,
            title: `${node.title || "分镜表"} · ${shotLabel}`,
            text: rowText,
          });
        }
      });
    }
    if (node.type === "video" || node.type === "image" || node.type === "audio") {
      const prompt = String(meta.prompt || "").trim();
      if (prompt) snippets.push({ nodeId: node.id, title: node.title || "分镜节点", text: prompt });
      if (Array.isArray(meta.subtitleEntries) && meta.subtitleEntries.length) {
        const subText = meta.subtitleEntries.map((entry) => String(entry?.text || "")).join(" ");
        if (subText.trim()) snippets.push({ nodeId: node.id, title: `${node.title || "视频"}字幕`, text: subText });
      }
    }
  }
  const clips = Array.isArray(canvasDoc?.timeline?.clips) ? canvasDoc.timeline.clips : [];
  const timelineSubs = clips
    .filter((clip) => clip?.kind === "subtitle" && String(clip.text || "").trim())
    .map((clip) => String(clip.text).trim())
    .join(" ");
  if (timelineSubs) snippets.push({ nodeId: "", title: "时间线字幕", text: timelineSubs });
  if (bible && typeof bible === "object") {
    const bibleText = [bible.title, bible.logline, bible.visualStyle, bible.taboos]
      .filter((item) => typeof item === "string" && item.trim())
      .join(" ");
    if (bibleText) snippets.push({ nodeId: "", title: "创作设定集", text: bibleText });
  }
  return snippets;
}

function buildCardRecordFromAsset(asset, fallbackNode) {
  const meta = fallbackNode?.metadata || {};
  const hasExplicitVersion = typeof asset?.data?.version === "number" || typeof meta.entityVersion === "number";
  const hasLockMetadata =
    typeof asset?.data?.locked === "boolean" ||
    typeof meta.entityLocked === "boolean" ||
    typeof asset?.data?.version === "number";
  const version = parseEntityVersionNum(asset?.data?.version ?? meta.entityVersion, meta.characterVersionId);
  const reps = Array.isArray(asset?.data?.representations) ? asset.data.representations : [];
  const primaryRep = reps.find((r) => r?.role === "primary") || reps[0];
  const coverUrl = primaryRep?.url || asset?.coverUrl || meta.characterCoverUrl || "";
  const coverStorageKey =
    primaryRep?.storageKey ||
    (primaryRep?.resourceId ? `resource:${primaryRep.resourceId}` : "") ||
    meta.storageKey ||
    (extractResourceIdFromUrl(coverUrl) ? `resource:${extractResourceIdFromUrl(coverUrl)}` : "");
  const liveVersionToken = String(asset?.primaryVersionId || asset?.updatedAt || "").trim();
  const nodeVersionToken = String(meta.characterVersionId || "").trim();
  return {
    assetId: asset?.id || String(meta.characterAssetId || "").trim(),
    title: asset?.title || meta.characterName || fallbackNode?.title || "未命名主体",
    category: asset?.category || meta.entityCategory || "character",
    version,
    versionLabel: hasExplicitVersion ? `v${version}` : (nodeVersionToken && /^v\d+$/i.test(nodeVersionToken) ? nodeVersionToken : "v1"),
    hasVersionLockMetadata: hasLockMetadata,
    liveVersionToken,
    nodeVersionToken,
    locked: asset?.data?.locked === true || meta.entityLocked === true,
    projectExclusive: asset?.data?.projectExclusive === true || meta.entityProjectExclusive === true,
    hasVoice: Boolean(
      asset?.data?.voice?.voiceKey ||
        asset?.data?.voice?.sampleResourceId ||
        asset?.data?.voice?.sampleUrl ||
        meta.characterVoiceStatus === "ready",
    ),
    repCount: reps.length || Number(meta.entityRepresentationCount || (coverStorageKey || coverUrl ? 1 : 0)),
    coverStorageKey,
    coverUrl,
    definition: asset?.data?.definition || meta.characterDefinition || {},
    voice: asset?.data?.voice || meta.characterVoiceProfile || null,
    nodeId: fallbackNode?.id || "",
  };
}

export function collectSubjectCardAudit(canvasDoc, entities = [], bible = null) {
  // entities 仅作为按 ID 反查的素材库索引，绝不把全工作区无关项目的主体卡混进当前剧集。
  const entityLookup = new Map();
  for (const asset of Array.isArray(entities) ? entities : []) {
    if (!asset || asset.kind !== "entity" || asset.primaryVersionId) continue;
    entityLookup.set(asset.id, asset);
  }

  const byId = new Map();
  const nodes = Array.isArray(canvasDoc?.nodes) ? canvasDoc.nodes : [];

  const registerReferencedAsset = (assetId, fallbackNode = null) => {
    const aid = String(assetId || "").trim();
    if (!aid) return null;
    const asset = entityLookup.get(aid) || null;
    const existing = byId.get(aid);
    if (!existing) {
      if (!asset && !fallbackNode) return null;
      const card = buildCardRecordFromAsset(asset, fallbackNode);
      byId.set(aid, card);
      return card;
    }
    if (fallbackNode) {
      existing.nodeId = existing.nodeId || fallbackNode.id;
      const nodeVer = parseEntityVersionNum(fallbackNode.metadata?.entityVersion, fallbackNode.metadata?.characterVersionId);
      if (nodeVer > existing.version) {
        existing.version = nodeVer;
        existing.versionLabel = `v${nodeVer}`;
      }
      if (!existing.nodeVersionToken && fallbackNode.metadata?.characterVersionId) {
        existing.nodeVersionToken = String(fallbackNode.metadata.characterVersionId).trim();
      }
    }
    return existing;
  };

  // 1. 当前画布上的主体卡节点
  for (const node of nodes) {
    const meta = node?.metadata;
    if (meta?.workflowKind !== "character" || !meta.characterAssetId) continue;
    registerReferencedAsset(meta.characterAssetId, node);
  }

  // 2. 当前画布镜头节点绑定的主体卡版本快照
  for (const node of nodes) {
    const snaps = Array.isArray(node?.metadata?.boundEntityVersions) ? node.metadata.boundEntityVersions : [];
    for (const snap of snaps) {
      if (snap?.assetId) registerReferencedAsset(snap.assetId, null);
    }
  }

  // 3. 当前项目创作设定集引用的角色/场景主卡
  if (bible && typeof bible === "object") {
    for (const ch of Array.isArray(bible.characters) ? bible.characters : []) {
      if (ch?.referenceAssetId) registerReferencedAsset(ch.referenceAssetId, null);
    }
    for (const loc of Array.isArray(bible.locations) ? bible.locations : []) {
      if (loc?.referenceAssetId) registerReferencedAsset(loc.referenceAssetId, null);
    }
  }

  // 4. 归属当前画布/当前项目的专属主体卡，或直接取材自当前画布节点资源的主体卡
  // （避免助手调用 asset.entity.upsert 未放上画布时面板误报 0/0，同时绝不混入无关工作区项目）
  const currentCanvasId = String(canvasDoc?.id || "").trim();
  const currentProjectId = String(canvasDoc?.projectId || "").trim();
  const canvasResourceIds = new Set();
  for (const node of nodes) {
    const meta = node?.metadata;
    if (!meta || !["image", "video", "audio"].includes(node.type)) continue;
    const rid =
      extractResourceIdFromStorageKey(meta.storageKey) ||
      extractResourceIdFromUrl(meta.content) ||
      extractResourceIdFromUrl(meta.url);
    if (rid) canvasResourceIds.add(rid);
  }
  for (const asset of entityLookup.values()) {
    if (byId.has(asset.id)) continue;
    const assetCanvasId = String(asset?.metadata?.canvasId || "").trim();
    const assetProjectId = String(asset?.projectId || asset?.metadata?.projectId || "").trim();
    const belongsToForeignProject = Boolean(currentProjectId && assetProjectId && assetProjectId !== currentProjectId);
    if (belongsToForeignProject) continue;
    const matchesProjectScope =
      (currentCanvasId && assetCanvasId === currentCanvasId) ||
      (currentProjectId && assetProjectId === currentProjectId);
    const belongsToForeignCanvas = Boolean(
      currentCanvasId && assetCanvasId && assetCanvasId !== currentCanvasId && !matchesProjectScope,
    );
    if (belongsToForeignCanvas) continue;
    const reps = Array.isArray(asset?.data?.representations) ? asset.data.representations : [];
    const matchesCanvasMedia =
      canvasResourceIds.size > 0 &&
      reps.some((rep) => {
        const rid =
          String(rep?.resourceId || "").trim() ||
          extractResourceIdFromStorageKey(rep?.storageKey) ||
          extractResourceIdFromUrl(rep?.url);
        return rid && canvasResourceIds.has(rid);
      });
    if (matchesProjectScope || matchesCanvasMedia) {
      registerReferencedAsset(asset.id, null);
    }
  }

  const staleShots = [];
  for (const node of nodes) {
    if (!node || !["image", "video", "audio"].includes(node.type)) continue;
    const meta = node.metadata || {};
    if (!meta.storageKey && !meta.content) continue;
    const snaps = Array.isArray(meta.boundEntityVersions) ? meta.boundEntityVersions : [];
    for (const snap of snaps) {
      const aid = String(snap?.assetId || "").trim();
      if (!aid) continue;
      const live = byId.get(aid);
      const usedVersion = parseEntityVersionNum(snap?.version, snap?.versionLabel);
      if (live && live.version > usedVersion) {
        staleShots.push({
          nodeId: node.id,
          nodeTitle: node.title || node.id,
          assetId: aid,
          entityTitle: live.title || snap.title || aid,
          usedVersion,
          currentVersion: live.version,
        });
      }
    }
  }

  // 兼容旧版宿主（未带整数 version 时）：检测画布主体卡副本 characterVersionId 与素材库 updatedAt 漂移
  const staleCanvasCards = [];
  for (const card of byId.values()) {
    if (
      !card.hasVersionLockMetadata &&
      card.nodeId &&
      card.nodeVersionToken &&
      card.liveVersionToken &&
      !/^v\d+$/i.test(card.nodeVersionToken) &&
      card.nodeVersionToken !== card.liveVersionToken
    ) {
      staleCanvasCards.push(card);
    }
  }

  const cards = [...byId.values()];
  return {
    cards,
    staleShots,
    staleCanvasCards,
    hasVersionLockMetadata: cards.some((c) => c.hasVersionLockMetadata),
  };
}

function scanPatterns(snippets, patterns) {
  const hits = [];
  for (const snippet of snippets) {
    for (const rule of patterns) {
      const match = snippet.text.match(rule.re);
      if (match) {
        hits.push({
          label: rule.label,
          matched: match[0],
          nodeId: snippet.nodeId,
          title: snippet.title,
        });
      }
    }
  }
  return hits;
}

export function evaluateComplianceAndCraft({
  platform = "wechat-drama",
  canvasDoc = null,
  siblingCanvases = [],
  bible = null,
  entities = [],
  mediaOverview = null,
  mediaCheck = null,
  mediaProbeError = "",
  selectedVideoNode = null,
  timeline = null,
  ignoredIds = [],
  manualConfirmations = {},
} = {}) {
  const preset = getPlatformPreset(platform);
  const ignoredSet = new Set(Array.isArray(ignoredIds) ? ignoredIds : []);
  const videos = collectCanvasVideos(canvasDoc);
  const target =
    selectedVideoNode ||
    videos.find((item) => item.hasDerivedAiLabel || Boolean(item.aiLabelText)) ||
    videos[videos.length - 1] ||
    null;
  const activeTimeline = timeline || canvasDoc?.timeline || null;
  const timelineDurationMs = Number(activeTimeline?.durationMs || 0);
  const durationMs = Number(mediaOverview?.durationMs || target?.durationMs || timelineDurationMs || 0);
  const width = Number(mediaOverview?.width || target?.width || 0);
  const height = Number(mediaOverview?.height || target?.height || 0);
  const hasAudio =
    typeof mediaOverview?.hasAudio === "boolean"
      ? mediaOverview.hasAudio
      : typeof target?.hasAudio === "boolean"
        ? target.hasAudio
        : null;

  const snippets = collectCanvasTextSnippets(canvasDoc, bible);
  const subjectAudit = collectSubjectCardAudit(canvasDoc, entities, bible);

  const admissionChecks = [];
  const craftChecks = [];

  // 1. Duration compliance check
  if (durationMs <= 0) {
    admissionChecks.push({
      id: "duration",
      title: "成片时长核验",
      severity: "red",
      detail: "尚未检测到已渲染成片视频或有效时间线时长，无法核验单集时长门槛。",
      basis: preset.ruleBasis,
      nodeId: target?.id || "",
    });
  } else if (durationMs < preset.minDurationMs) {
    const minSec = Math.round(preset.minDurationMs / 1000);
    admissionChecks.push({
      id: "duration",
      title: "单集时长未达平台门槛",
      severity: platform === "hongguo-douyin" ? "yellow" : "red",
      detail: `当前成片 ${formatDurationClock(durationMs)}（${Math.round(durationMs / 1000)}s），低于「${preset.label}」建议/最低门槛 ${minSec}s；不完整切片容易触发平台降权或退审。`,
      basis: preset.ruleBasis,
      nodeId: target?.id || "",
    });
  } else if (durationMs > preset.maxDurationMs) {
    admissionChecks.push({
      id: "duration",
      title: "单集时长超出微短剧上限",
      severity: "red",
      detail: `当前成片 ${formatDurationClock(durationMs)}，超出单集 ${Math.round(preset.maxDurationMs / 60000)} 分钟上限。`,
      basis: preset.ruleBasis,
      nodeId: target?.id || "",
    });
  } else {
    admissionChecks.push({
      id: "duration",
      title: "单集时长达标",
      severity: "pass",
      detail: `实测成片时长 ${formatDurationClock(durationMs)}（${Math.round(durationMs / 1000)}s），符合「${preset.label}」时长范围。`,
      basis: preset.ruleBasis,
      nodeId: target?.id || "",
    });
  }

  // 2. Orientation & resolution check
  if (width > 0 && height > 0) {
    const isVertical = height >= width;
    if (preset.preferVertical && !isVertical) {
      admissionChecks.push({
        id: "resolution",
        title: "画幅非 9:16 竖屏",
        severity: "yellow",
        detail: `当前视频分辨率 ${width}×${height}（横屏），「${preset.label}」推荐 9:16 竖屏（1080×1920）。`,
        nodeId: target?.id || "",
      });
    } else if (Math.min(width, height) < 720) {
      admissionChecks.push({
        id: "resolution",
        title: "分辨率偏低",
        severity: "yellow",
        detail: `当前分辨率 ${width}×${height}，低于 720p 清晰度建议，可能影响推荐流量。`,
        nodeId: target?.id || "",
      });
    } else {
      admissionChecks.push({
        id: "resolution",
        title: "分辨率与画幅规格正常",
        severity: "pass",
        detail: `实测分辨率 ${width}×${height}${isVertical ? "（竖屏）" : "（横屏）"}。`,
        nodeId: target?.id || "",
      });
    }
  } else {
    admissionChecks.push({
      id: "resolution",
      title: "分辨率待核验",
      severity: "yellow",
      detail: "尚未读取到目标成片的真实像素宽高（请确认已生成成片或点击刷新体检）。",
      nodeId: target?.id || "",
    });
  }

  // 3. Explicit AI disclosure label check (aligns with backend derivedKind="video_label" & labelText)
  const hasExplicitAiLabel = Boolean(
    target &&
      (target.hasDerivedAiLabel ||
        target.aiLabelText ||
        /AI\s*(生成|创作|辅助)/i.test(target.title)),
  );
  if (hasExplicitAiLabel) {
    admissionChecks.push({
      id: "ai_label",
      title: "显式 AI 合规标识已就绪",
      severity: "pass",
      detail: `已检测到本地合规角标「${target.aiLabelText || "AI生成"}」，符合 AI 合成内容显著标识要求。`,
      nodeId: target?.id || "",
    });
  } else {
    admissionChecks.push({
      id: "ai_label",
      title: "缺少显著 AI 生成标识",
      severity: "red",
      detail: "未检测到「AI生成 / AI创作」本地角标。可点下方按钮 0 元本地一键补加（不破坏原视频）。",
      basis: "《人工智能生成合成内容标识办法》及平台上线规范",
      nodeId: target?.id || "",
      fixAction: target ? "add_ai_label" : "",
    });
  }

  // 4. Audio & black-frame/silence health check (0-cost media.overview -> media.check)
  const blackIntervals = Array.isArray(mediaCheck?.blackIntervals) ? mediaCheck.blackIntervals : [];
  const silenceIntervals = Array.isArray(mediaCheck?.silenceIntervals) ? mediaCheck.silenceIntervals : [];
  const maxBlackMs = blackIntervals.reduce(
    (max, item) => Math.max(max, Number(item?.durationMs || (item?.endMs - item?.startMs) || 0)),
    0,
  );
  const maxSilenceMs = silenceIntervals.reduce(
    (max, item) => Math.max(max, Number(item?.durationMs || (item?.endMs - item?.startMs) || 0)),
    0,
  );
  if (hasAudio === false) {
    admissionChecks.push({
      id: "audio_health",
      title: "成片缺少音轨",
      severity: "red",
      detail: "实测成片无音频轨，微短剧上线前须配齐对白、旁白或配乐。",
      nodeId: target?.id || "",
    });
  } else if (maxBlackMs >= 3000) {
    admissionChecks.push({
      id: "audio_health",
      title: "检测到较长黑场片段",
      severity: "red",
      detail: `本地 media.check 检测到最长 ${(maxBlackMs / 1000).toFixed(1)} 秒黑场（≥3 秒易被判卡顿/残片）。`,
      nodeId: target?.id || "",
    });
  } else if (maxBlackMs >= 1500 || maxSilenceMs >= 2500) {
    admissionChecks.push({
      id: "audio_health",
      title: "存在黑场或异常静音区间",
      severity: "yellow",
      detail: `本地检测：最长黑场 ${(maxBlackMs / 1000).toFixed(1)}s，最长静音 ${(maxSilenceMs / 1000).toFixed(1)}s，建议在时间线裁剪收紧节奏。`,
      nodeId: target?.id || "",
    });
  } else if (mediaCheck) {
    admissionChecks.push({
      id: "audio_health",
      title: "音轨与黑场技术体检通过",
      severity: "pass",
      detail: "本地 media.check 未发现异常长黑场（≥1.5s）或超长静音（≥2.5s）。",
      nodeId: target?.id || "",
    });
  } else if (mediaProbeError) {
    admissionChecks.push({
      id: "audio_health",
      title: "黑场/静音体检未完成",
      severity: "yellow",
      detail: `本地媒体检测未成功执行（${mediaProbeError}），请确认视频已就绪后重试。`,
      nodeId: target?.id || "",
    });
  } else {
    admissionChecks.push({
      id: "audio_health",
      title: "黑场/静音体检尚未运行",
      severity: "yellow",
      detail: "点击「刷新体检」后将自动调用 0 元本地 media.check 检测黑场与静音。",
      nodeId: target?.id || "",
    });
  }

  // 5. WeChat 12-01 AI production proof video requirement
  if (preset.requireProofVideo) {
    admissionChecks.push({
      id: "wechat_proof_video",
      title: "微信 12-01 AI 制作过程证明视频（MP4）",
      severity: manualConfirmations.proofVideoExported ? "pass" : "yellow",
      detail: manualConfirmations.proofVideoExported
        ? "本轮已本地合成并保存 AI 制作过程证明视频（MP4），随剧集一并提交提审即可。"
        : "微信短剧 12-01 新规要求 AI 漫剧/短剧提审附带 AI 制作过程证明材料。点击下方「合成微信 12-01 AI 证明视频 (.mp4)」即可 0 元本地自动生成。",
      basis: preset.ruleBasis,
      fixAction: "generate_proof_video",
    });
  }

  // 6. Local 0-cost content redline scan (includes storyboard rows, script/text nodes, prompts, subtitles, bible)
  const redlineHits = scanPatterns(snippets, REDLINE_PATTERNS);
  if (redlineHits.length > 0) {
    const first = redlineHits[0];
    admissionChecks.push({
      id: "content_redlines",
      title: `文本/字幕命中 ${redlineHits.length} 处高危合规词`,
      severity: "red",
      detail: `首个命中：「${first.title}」包含 ${first.label} 关键词「${first.matched}」，建议立刻改写避免卡审下架。`,
      nodeId: first.nodeId,
    });
  } else {
    admissionChecks.push({
      id: "content_redlines",
      title: "本地台词/剧本高危红线初筛通过",
      severity: "pass",
      detail: `已本地扫描 ${snippets.length} 处剧本、分镜表、提示词与字幕文本，未命中高危红线词（仅作初筛，不替代人工终审）。`,
    });
  }

  // 7. NRTA Dec 1 homogenized tropes advisory
  const tropeHits = scanPatterns(snippets, HOMOGENIZED_TROPE_PATTERNS);
  if (tropeHits.length > 0) {
    admissionChecks.push({
      id: "homogenized_tropes",
      title: `检测到 ${tropeHits.length} 处易触发同质化预警的套路词`,
      severity: "yellow",
      detail: `命中：${tropeHits.slice(0, 3).map((h) => `「${h.matched}」(${h.label})`).join("、")}。广电近期重点治理低质换皮套路，建议补实人物动机与现实细节。`,
      nodeId: tropeHits[0].nodeId,
    });
  }

  // 8. Manual legal confirmations (NRTA filing tier + portrait/voice rights)
  admissionChecks.push({
    id: "nrta_filing_confirm",
    title: "广电 16 号令分类备案/自审档位确认（人工勾选）",
    severity: manualConfirmations.nrtaFilingConfirmed ? "pass" : "manual",
    detail: "一类（≥100万，广电总局）/ 二类（30–100万，省级广电）/ 三类（<30万，平台自审）须由出品方自行确认并备案。",
    manualKey: "nrtaFilingConfirmed",
  });
  admissionChecks.push({
    id: "rights_confirm",
    title: "肖像权、声音权与原创制作自证（人工勾选）",
    severity: manualConfirmations.rightsConfirmed ? "pass" : "manual",
    detail: "确认全片不存在未经授权的真人面孔、名人声纹克隆或第三方搬运水印（本工具无法替代法律权属审查）。",
    manualKey: "rightsConfirmed",
  });

  // ── Craft Checklist (制作工艺单) ────────────────────────────────────────────
  if (subjectAudit.staleShots.length > 0) {
    const sample = subjectAudit.staleShots
      .slice(0, 3)
      .map((s) => `「${s.nodeTitle}」(${s.entityTitle} v${s.usedVersion}→v${s.currentVersion})`)
      .join("、");
    craftChecks.push({
      id: "stale_entity_shots",
      title: `${subjectAudit.staleShots.length} 个镜头引用的主体卡已升版`,
      severity: "yellow",
      detail: `以下镜头仍使用旧版主体卡：${sample}。建议逐镜复查或重拍以防跨镜穿帮。`,
      nodeId: subjectAudit.staleShots[0].nodeId,
    });
  } else if (subjectAudit.staleCanvasCards.length > 0) {
    const sample = subjectAudit.staleCanvasCards.slice(0, 3).map((c) => `「${c.title}」`).join("、");
    craftChecks.push({
      id: "stale_entity_shots",
      title: `${subjectAudit.staleCanvasCards.length} 张画布主体卡副本落后于素材库`,
      severity: "yellow",
      detail: `画布上的主体卡 ${sample} 与素材库最新版本不一致，建议刷新主体卡后再复查关联镜头。`,
      nodeId: subjectAudit.staleCanvasCards[0].nodeId,
    });
  } else {
    craftChecks.push({
      id: "stale_entity_shots",
      title: "主体卡版本一致（无过时镜头）",
      severity: "pass",
      detail: subjectAudit.cards.length
        ? `当前剧集共关联 ${subjectAudit.cards.length} 张主体卡，未发现使用旧版主卡的镜头。`
        : "当前画布尚未绑定主体卡；多集长剧建议先建角色/场景/道具主卡再批量出镜。",
    });
  }

  const lockedCards = subjectAudit.cards.filter((c) => c.locked).length;
  const exclusiveCards = subjectAudit.cards.filter((c) => c.projectExclusive).length;
  if (subjectAudit.cards.length > 0 && !subjectAudit.hasVersionLockMetadata) {
    craftChecks.push({
      id: "subject_card_lock",
      title: `当前画布已绑定 ${subjectAudit.cards.length} 张主体卡`,
      severity: "pass",
      detail: `已关联 ${subjectAudit.cards.length} 张主体卡（升级至主体卡版本锁能力后可进一步启用定稿锁定与项目专属标识）。`,
    });
  } else {
    craftChecks.push({
      id: "subject_card_lock",
      title: `主体卡定稿锁定（${lockedCards}/${subjectAudit.cards.length} 已锁）`,
      severity: subjectAudit.cards.length > 0 && lockedCards === subjectAudit.cards.length ? "pass" : "yellow",
      detail: subjectAudit.cards.length
        ? `已锁定 ${lockedCards} 张，标记「本项目专属」${exclusiveCards} 张；定稿锁可防止跨集拍摄漂移与跨剧撞脸。`
        : "尚未建立主体卡，建议先定妆建卡再批量出镜。",
    });
  }

  const bibleHasContent = Boolean(bible && (bible.title || bible.visualStyle || bible.characters?.length));
  const bibleSupportsLock = bible && typeof bible.locked === "boolean";
  craftChecks.push({
    id: "bible_lock",
    title: bible?.locked
      ? "创作设定集已定稿锁定"
      : bibleHasContent && !bibleSupportsLock
        ? "创作设定集已填写"
        : "创作设定集尚未锁定定稿",
    severity: bible?.locked || (bibleHasContent && !bibleSupportsLock) ? "pass" : "yellow",
    detail: bible?.locked
      ? `设定集 v${bible.revision || 1} 已冻结保护，助手只读遵守不会私自篡改画风与角色设定。`
      : bibleHasContent
        ? bibleSupportsLock
          ? `设定集 v${bible?.revision || 1} 仍处于可编辑状态，批量拍多集前建议在设定集抽屉点击「锁定定稿」。`
          : `已填写设定集 v${bible?.revision || 1}（共 ${bible?.characters?.length || 0} 个角色条目）。`
        : "尚未填写项目创作设定集，建议补全核心画风、色彩与禁忌规范。",
  });

  // Craft technical health: 0-cost freeze-frame detection & EBU R128 loudness check
  if (mediaCheck) {
    const freezeIntervals = Array.isArray(mediaCheck.freezeIntervals) ? mediaCheck.freezeIntervals : [];
    let longestFreeze = null;
    let maxFreezeMs = 0;
    for (const item of freezeIntervals) {
      const start = Number(item?.startMs || 0);
      const end = Number(item?.endMs || 0);
      const dur = Number(item?.durationMs || Math.max(0, end - start));
      if (dur > maxFreezeMs) {
        maxFreezeMs = dur;
        longestFreeze = { startMs: start, endMs: end, durationMs: dur };
      }
    }
    if (maxFreezeMs >= 3000 && longestFreeze) {
      craftChecks.push({
        id: "freeze_health",
        title: `检测到较长静帧/冻帧（${(maxFreezeMs / 1000).toFixed(1)}s）`,
        severity: "yellow",
        detail: `本地 media.check 在 ${formatDurationClock(longestFreeze.startMs)}–${formatDurationClock(longestFreeze.endMs)} 检测到连续 ${(maxFreezeMs / 1000).toFixed(1)} 秒静止画面（共 ${freezeIntervals.length} 处）；竖屏短剧首尾或中段长时间不动极易拉低完播率，建议替换为动态镜头或裁紧时长。`,
        nodeId: target?.id || "",
      });
    } else if (maxFreezeMs >= 1200 && longestFreeze) {
      craftChecks.push({
        id: "freeze_health",
        title: `检测到画面冻帧/静止片段（${(maxFreezeMs / 1000).toFixed(1)}s）`,
        severity: "yellow",
        detail: `本地 media.check 在 ${formatDurationClock(longestFreeze.startMs)}–${formatDurationClock(longestFreeze.endMs)} 检测到 ${(maxFreezeMs / 1000).toFixed(1)} 秒静止画面（共 ${freezeIntervals.length} 处），建议复查是否卡帧或收紧剪辑节奏。`,
        nodeId: target?.id || "",
      });
    } else {
      craftChecks.push({
        id: "freeze_health",
        title: "画面动态连续（无异常冻帧）",
        severity: "pass",
        detail: "本地 media.check 未发现 ≥1.2 秒的连续静帧或卡帧。",
        nodeId: target?.id || "",
      });
    }

    if (hasAudio !== false) {
      const lufs = typeof mediaCheck.loudnessLufs === "number" && Number.isFinite(mediaCheck.loudnessLufs)
        ? mediaCheck.loudnessLufs
        : null;
      const truePeak = typeof mediaCheck.truePeakDbfs === "number" && Number.isFinite(mediaCheck.truePeakDbfs)
        ? mediaCheck.truePeakDbfs
        : null;
      if (lufs !== null) {
        if (lufs < -20) {
          craftChecks.push({
            id: "loudness_health",
            title: `整片响度偏轻（${lufs.toFixed(1)} LUFS）`,
            severity: "yellow",
            detail: `实测集成响度 ${lufs.toFixed(1)} LUFS${truePeak !== null ? `（真峰值 ${truePeak.toFixed(1)} dBFS）` : ""}，低于抖音/红果手机端常见 -14 ~ -16 LUFS；建议在时间线开启「响度均衡」重新导出。`,
            nodeId: target?.id || "",
          });
        } else if (lufs > -10 || (truePeak !== null && truePeak > -0.5)) {
          craftChecks.push({
            id: "loudness_health",
            title: `整片响度偏高/存在削波风险（${lufs.toFixed(1)} LUFS）`,
            severity: "yellow",
            detail: `实测集成响度 ${lufs.toFixed(1)} LUFS${truePeak !== null ? `（真峰值 ${truePeak.toFixed(1)} dBFS）` : ""}，建议开启时间线「响度均衡」或压低峰值至 -1.5 dBFS 以下。`,
            nodeId: target?.id || "",
          });
        } else {
          craftChecks.push({
            id: "loudness_health",
            title: `整片响度适中（${lufs.toFixed(1)} LUFS）`,
            severity: "pass",
            detail: `实测集成响度 ${lufs.toFixed(1)} LUFS${truePeak !== null ? `（真峰值 ${truePeak.toFixed(1)} dBFS）` : ""}，适合手机端竖屏外放。`,
            nodeId: target?.id || "",
          });
        }
      }
    }
  }

  const episodes = Array.isArray(siblingCanvases) ? siblingCanvases : [];
  if (episodes.length > 1) {
    craftChecks.push({
      id: "episode_series",
      title: `同项目连载画布（共 ${episodes.length} 集）`,
      severity: "pass",
      detail: `已检测到同剧集工作区包含 ${episodes.length} 个关联画布，导出投稿表与证明视频时将自动汇总集数清单。`,
    });
  }

  const allChecks = [...admissionChecks, ...craftChecks];
  const redItems = admissionChecks.filter((item) => item.severity === "red");
  const effectiveRedItems = redItems.filter((item) => !ignoredSet.has(item.id));
  const yellowCount = allChecks.filter((item) => item.severity === "yellow").length;
  const passCount = allChecks.filter((item) => item.severity === "pass").length;
  const manualCount = admissionChecks.filter((item) => item.severity === "manual").length;

  return {
    platform: preset,
    targetVideo: target,
    durationMs,
    width,
    height,
    hasAudio,
    admissionChecks,
    craftChecks,
    subjectAudit,
    summary: {
      redCount: redItems.length,
      effectiveRedCount: effectiveRedItems.length,
      unresolvedRedIds: redItems.map((item) => item.id),
      yellowCount,
      passCount,
      manualCount,
      // 剪映式非拦截原则：永远允许用户继续导出，但如实记录忽略项。
      canExport: true,
    },
  };
}

export function buildHongguo13ItemDraft(params = {}) {
  const subjectAudit =
    params.evaluation?.subjectAudit ||
    params.subjectAudit ||
    collectSubjectCardAudit(params.canvasDoc, params.entities, params.bible);
  return buildHongguo13ItemDraftBase({ ...params, subjectAudit });
}
