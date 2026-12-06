// 微短剧发行交付产物构建器（零 DOM 依赖）：
//   1. 微信 12-01 AI 制作过程证明视频（editing.Project v2 临时时间线）
//   2. 红果 / 抖音微短剧 13 项投稿信息表（Markdown 草稿）
//   3. 微短剧合规体检与发行交付报告（Markdown，如实记录忽略项与未核验维度）

export const DISCLAIMER_TEXT =
  "免责声明：本插件仅提供上线前本地自查、资产版本溯源与提交材料整理，不构成任何播出平台或主管部门的正式审核结论，亦不承诺或宣称达到任何平台内部评级（如“红果 S/S+ 级”）。最终过审结果以平台及广电主管部门正式审核为准。";

export const SHOT_FAILURE_REASONS = [
  { code: "identity", label: "身份漂移", hint: "人物五官、发型、服化道跨镜头不一致" },
  { code: "lipsync", label: "口型/音画", hint: "对白口型不同步、抢拍、穿声或静音异常" },
  { code: "freeze", label: "静帧/黑场", hint: "镜头卡死不动、首尾黑场或画面闪烁崩坏" },
  { code: "blocking", label: "站位/穿帮", hint: "人物越轴、手部畸变、道具凭空增减" },
  { code: "subtitle", label: "字幕错漏", hint: "错别字、断行生硬、字幕被底部 UI 遮挡" },
  { code: "ai_label", label: "AI 标识", hint: "缺失显著 AI 标识或角标遮挡人物/字幕" },
  { code: "rights", label: "权利风险", hint: "疑似真人肖像、声音克隆或第三方水印未清理" },
];

export function formatDurationClock(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function extractResourceIdFromStorageKey(storageKey) {
  const raw = String(storageKey || "").trim();
  if (!raw.startsWith("resource:")) return "";
  return raw.slice("resource:".length).trim();
}

export function extractResourceIdFromUrl(url) {
  const raw = String(url || "").trim();
  const match = raw.match(/\/(?:api\/)?resources\/([^/?#]+)\/file/i);
  if (!match?.[1]) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function buildProofVideoTimeline({ slideResourceIds = [], videoClip = null, width = 1080, height = 1920 } = {}) {
  const validSlides = slideResourceIds
    .map((id) => String(id || "").trim())
    .filter(Boolean);
  if (!validSlides.length) {
    throw new Error("至少需要 1 张制作证明画面才能合成证明视频");
  }
  const videoResId =
    videoClip?.resourceId ||
    extractResourceIdFromStorageKey(videoClip?.storageKey) ||
    extractResourceIdFromUrl(videoClip?.contentUrl);
  const rawVideoDurationMs = Math.max(0, Math.round(Number(videoClip?.durationMs || 0)));
  // Target 30–42s total proof MP4 duration (WeChat 12-01 sweet spot).
  const excerptMs = videoResId && rawVideoDurationMs > 0
    ? Math.min(rawVideoDurationMs, 14_000)
    : 0;
  const desiredTotalMs = 34_000;
  const perSlideMs = Math.max(
    4_000,
    Math.min(8_000, Math.round((desiredTotalMs - excerptMs) / validSlides.length)),
  );

  const clips = [];
  let cursorMs = 0;
  validSlides.forEach((resId, index) => {
    clips.push({
      id: `proof-slide-${index + 1}`,
      trackId: "track-proof-video",
      kind: "image",
      startMs: cursorMs,
      durationMs: perSlideMs,
      title: `AI 制作证明页 ${index + 1}`,
      directMedia: {
        id: resId,
        kind: "image",
        storageKey: `resource:${resId}`,
      },
    });
    cursorMs += perSlideMs;
  });

  if (videoResId && excerptMs >= 1000) {
    clips.push({
      id: "proof-episode-excerpt",
      trackId: "track-proof-video",
      kind: "video",
      startMs: cursorMs,
      durationMs: excerptMs,
      sourceStartMs: 0,
      sourceDurationMs: rawVideoDurationMs,
      volume: 1,
      title: videoClip?.title || "成片实拍片段",
      directMedia: {
        id: videoResId,
        kind: "video",
        storageKey: `resource:${videoResId}`,
      },
    });
    cursorMs += excerptMs;
  }

  return {
    version: 2,
    durationMs: cursorMs,
    output: {
      width,
      height,
      fps: 30,
      sampleRate: 44100,
      burnSubtitles: false,
    },
    tracks: [
      {
        id: "track-proof-video",
        kind: "video",
        visible: true,
        muted: false,
        label: "AI 制作证明轨",
      },
    ],
    clips,
  };
}

export function buildHongguo13ItemDraft({
  canvasDoc = null,
  siblingCanvases = [],
  bible = null,
  subjectAudit = null,
  evaluation = null,
} = {}) {
  const workTitle = bible?.title?.trim() || canvasDoc?.title?.trim() || "未命名微短剧";
  const episodes = Array.isArray(siblingCanvases) && siblingCanvases.length
    ? siblingCanvases
    : [{ canvasId: canvasDoc?.id || "", title: canvasDoc?.title || workTitle }];
  const resolvedAudit = evaluation?.subjectAudit || subjectAudit || { cards: [], staleShots: [] };
  const nodes = Array.isArray(canvasDoc?.nodes) ? canvasDoc.nodes : [];
  const modelsUsed = [
    ...new Set(
      nodes
        .map((n) => String(n?.metadata?.model || "").trim())
        .filter(Boolean),
    ),
  ];
  const audioModelsUsed = [
    ...new Set(
      nodes
        .filter((n) => n?.type === "audio")
        .map((n) => String(n?.metadata?.model || "").trim())
        .filter(Boolean),
    ),
  ];
  const characters = resolvedAudit.cards.filter((c) => c.category === "character");
  const environments = resolvedAudit.cards.filter((c) => c.category === "environment");
  const durationText = evaluation?.durationMs > 0 ? formatDurationClock(evaluation.durationMs) : "待检测";
  const resText = evaluation?.width > 0 && evaluation?.height > 0 ? `${evaluation.width}×${evaluation.height}` : "待检测";

  const formatCardTag = (c) => {
    const parts = [c.versionLabel || `v${c.version}`];
    if (c.locked) parts.push("已定稿锁定");
    if (c.projectExclusive) parts.push("本项目专属");
    if (c.hasVoice) parts.push("已绑音色");
    return `${c.title}（${parts.join("·")}）`;
  };

  const items = [
    { index: 1, title: "作品名称", value: workTitle },
    { index: 2, title: "集数与单集规格", value: `共 ${episodes.length} 集；当前集实测时长 ${durationText}，分辨率 ${resText}` },
    { index: 3, title: "题材定位与核心梗概", value: bible?.logline?.trim() || "（待补填：一句话交代主角、核心冲突与反差看点）" },
    { index: 4, title: "广电 16 号令分类档位自评", value: "（请勾选：□ 一类 ≥100万 □ 二类 30–100万 □ 三类 <30万平台自审）" },
    {
      index: 5,
      title: "核心角色档案与主体卡版本",
      value: characters.length
        ? characters.map(formatCardTag).join("；")
        : "（待补填角色设定与定妆图）",
    },
    {
      index: 6,
      title: "主要场景与视觉画风规范",
      value: [bible?.visualStyle?.trim(), bible?.colorPalette?.trim(), environments.map((e) => `${e.title}(${e.versionLabel || `v${e.version}`})`).join("、")].filter(Boolean).join(" | ") || "（待补填）",
    },
    { index: 7, title: "镜头语言与创作禁忌", value: [bible?.cameraRules?.trim(), bible?.taboos?.trim()].filter(Boolean).join(" | ") || "无特别说明" },
    { index: 8, title: "AI 制作工具与模型溯源", value: `BeefTV（beeftv.cn）；实际调用模型：${modelsUsed.length ? modelsUsed.join("、") : "（待生成后自动记录）"}` },
    {
      index: 9,
      title: "AI 合成内容显著标识说明",
      value: evaluation?.admissionChecks?.find((c) => c.id === "ai_label")?.severity === "pass"
        ? `已在成片角落添加本地合规角标「${evaluation?.targetVideo?.aiLabelText || "AI生成"}」`
        : "当前尚未检测到 AI 角标（建议在 BeefTV 内一键免费补加后再提交）",
    },
    {
      index: 10,
      title: "配音与音频来源声明",
      value: characters.some((c) => c.hasVoice)
        ? `角色音色已在 BeefTV 主体卡中绑定与复用（${characters.filter((c) => c.hasVoice).map((c) => c.title).join("、")}），无未经授权的名人声纹克隆`
        : audioModelsUsed.length
          ? `已通过 BeefTV 调用音频模型生成配音/配乐（${audioModelsUsed.join("、")}），无未经授权的名人声纹克隆（最终权属由出品方核实确认）`
          : "（请写明配音方案：系统合规音色 / 真人配音授权 / 原创 BGM）",
    },
    { index: 11, title: "肖像权与原创版权自证", value: "全部画面由创作者编写分镜提示词并在 BeefTV 原创生成，不含第三方搬运片段或未授权真人肖像（由出品方最终核实签字）" },
    {
      index: 12,
      title: "上线前自查结果摘要",
      value: evaluation
        ? `合规准入红线 ${evaluation.summary.redCount} 项、建议项 ${evaluation.summary.yellowCount} 项、主体卡过时镜头 ${resolvedAudit.staleShots.length} 个`
        : "尚未运行体检",
    },
    { index: 13, title: "出品方 / 联系人与交付附件清单", value: "出品方：____ | 联系人：____ | 附件：正片 MP4 + 合规体检报告 + 微信 12-01 AI 制作证明视频（如投微信）" },
  ];

  const markdownLines = [
    `# ${workTitle} · 红果 / 抖音微短剧 13 项投稿信息表（草稿）`,
    "",
    `> 由 BeefTV（https://beeftv.cn）微短剧合规与发行交付插件自动预填，提交前请出品方逐项核对签认。`,
    "",
    ...items.map((item) => `## ${item.index}. ${item.title}\n${item.value}\n`),
    "## 附：关联剧集画布清单",
    ...episodes.map((ep, idx) => {
      const epId = ep.canvasId || ep.id || "-";
      return `- 第 ${idx + 1} 集：${ep.title || epId}（ID: \`${epId}\`）`;
    }),
    "",
    `> ${DISCLAIMER_TEXT}`,
    "",
  ];

  return {
    workTitle,
    items,
    markdown: markdownLines.join("\n"),
  };
}

export function buildComplianceDeliveryReportMarkdown({
  canvasDoc = null,
  siblingCanvases = [],
  bible = null,
  evaluation,
  ignoredRedIds = [],
  proofVideoSummary = "",
  shotDefectNotes = [],
  omniReview = null,
} = {}) {
  const workTitle = bible?.title?.trim() || canvasDoc?.title?.trim() || "未命名作品";
  const now = new Date().toISOString();
  const severityTag = (sev) =>
    sev === "red" ? "🔴 红线提醒" : sev === "yellow" ? "🟡 建议优化" : sev === "manual" ? "📋 人工自证" : "✅ 已通过";
  const ignoredSet = new Set(Array.isArray(ignoredRedIds) ? ignoredRedIds : []);
  const durationDisplay = evaluation.durationMs > 0 ? formatDurationClock(evaluation.durationMs) : "待检测";
  const resolutionDisplay = evaluation.width > 0 && evaluation.height > 0 ? `${evaluation.width}×${evaluation.height}` : "待检测";

  const lines = [
    `# ${workTitle} · 微短剧合规体检与发行交付报告`,
    "",
    `- **生成时间**：${now}`,
    `- **目标平台**：${evaluation.platform.label}（${evaluation.platform.ruleBasis}）`,
    `- **目标成片**：${evaluation.targetVideo?.title || "未选定"}（时长 ${durationDisplay}，分辨率 ${resolutionDisplay}）`,
    `- **剧集数量**：${Math.max(1, Array.isArray(siblingCanvases) ? siblingCanvases.length : 1)} 集`,
    `- **体检汇总**：红线 ${evaluation.summary.redCount} 项（已忽略 ${ignoredSet.size} 项） / 建议 ${evaluation.summary.yellowCount} 项 / 人工自证 ${evaluation.summary.manualCount} 项 / 通过 ${evaluation.summary.passCount} 项`,
    ...(proofVideoSummary ? [`- **微信 12-01 证明视频**：${proofVideoSummary}`] : []),
    "",
    "## 一、合规准入单（官方规范自查）",
    "",
    ...evaluation.admissionChecks.map((item) => {
      const ignoredNote = ignoredSet.has(item.id) ? " **[用户已选择忽略提醒继续导出]**" : "";
      return `- ${severityTag(item.severity)} **${item.title}**${ignoredNote}：${item.detail}`;
    }),
    "",
    "## 二、制作工艺单（资产一致性与版本溯源）",
    "",
    ...evaluation.craftChecks.map((item) => `- ${severityTag(item.severity)} **${item.title}**：${item.detail}`),
    "",
  ];

  if (Array.isArray(shotDefectNotes) && shotDefectNotes.length > 0) {
    lines.push("## 三、单镜返工问题单（7 类标准缺陷原因码）", "");
    for (const note of shotDefectNotes) {
      const reason = SHOT_FAILURE_REASONS.find((r) => r.code === note.reasonCode);
      lines.push(`- **[${reason ? reason.label : note.reasonCode}]** 节点「${note.nodeTitle || note.nodeId}」：${note.comment || reason?.hint || ""}`);
    }
    lines.push("");
  }

  if (omniReview && Array.isArray(omniReview.segments) && omniReview.segments.length > 0) {
    lines.push(
      `## AI 导演音画审片意见（${omniReview.model || "Omni"}）`,
      "",
      `- **审片范围**：00:00–${formatDurationClock(omniReview.reviewedUntilMs || omniReview.totalDurationMs)}${omniReview.truncated ? `（全片 ${formatDurationClock(omniReview.totalDurationMs)}，本轮最多分段审查前 ${omniReview.segments.length} 段）` : "（已覆盖全片）"}`,
      "",
    );
    for (const seg of omniReview.segments) {
      lines.push(`### 片段 ${seg.rangeLabel}`, "", seg.observations || "（无额外发现）", "");
    }
  }

  lines.push(
    "## 未验证维度如实声明",
    omniReview?.segments?.length
      ? "- 本报告已结合本地 `media.check` 技术指标与分段多模态审片意见；模型观察仍可能存在遗漏，上线前请创作者结合原片与平台最新细则最终复核。"
      : "- 本报告中的自动检测基于画布元数据、本地剧本/分镜表/字幕关键词与本地 `media.check` 技术指标；连续动作流畅度、真实人物口型同步与精细画面穿帮须由创作者人工审片或点击「AI 导演审片（Omni）」复核。",
    "",
    `> ${DISCLAIMER_TEXT}`,
    "",
  );
  return lines.join("\n");
}
