// 微信 12-01 AI 制作过程证明视频（MP4）画面生成器（1080×1920 竖屏 PNG 帧）。
// 使用浏览器原生 Canvas 2D 与系统中文无衬线字体渲染清晰文字与真实主体卡定妆图，
// 再通过 BeefTV 免费本地 FFmpeg 渲染管线（canvas.timeline.render_adhoc）拼接真实成片片段输出 MP4。

import { extractResourceIdFromStorageKey, extractResourceIdFromUrl, formatDurationClock } from "./delivery-builders.js";

const FONT_STACK = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';

function wrapLines(ctx, text, maxWidth, maxLines = 4) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return [];
  const lines = [];
  let line = "";
  for (const ch of raw) {
    const candidate = line + ch;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) break;
    } else {
      line = candidate;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && raw.length > lines.join("").length) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, -1)}…`;
  }
  return lines;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBaseFrame(ctx, width, height, stepTag, pageTitle, subtitle) {
  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, "#0b1020");
  grad.addColorStop(1, "#121a2f");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(72, 96, 96, 8);

  ctx.font = `600 28px ${FONT_STACK}`;
  ctx.fillStyle = "#93c5fd";
  ctx.fillText(stepTag, 72, 162);

  ctx.font = `700 58px ${FONT_STACK}`;
  ctx.fillStyle = "#f8fafc";
  const titleLines = wrapLines(ctx, pageTitle, width - 144, 2);
  titleLines.forEach((line, i) => {
    ctx.fillText(line, 72, 240 + i * 74);
  });

  if (subtitle) {
    ctx.font = `400 30px ${FONT_STACK}`;
    ctx.fillStyle = "#94a3b8";
    const subLines = wrapLines(ctx, subtitle, width - 144, 2);
    subLines.forEach((line, i) => {
      ctx.fillText(line, 72, 240 + titleLines.length * 74 + 14 + i * 44);
    });
  }

  ctx.fillStyle = "rgba(255,255,255,0.08)";
  ctx.fillRect(72, height - 150, width - 144, 2);
  ctx.font = `500 26px ${FONT_STACK}`;
  ctx.fillStyle = "#cbd5e1";
  ctx.fillText("BeefTV 原创 AI 创作工作流制作证明 · https://beeftv.cn", 72, height - 96);
}

async function loadImageFromCard(host, card) {
  try {
    let blob = null;
    const storageKey = card.coverStorageKey || (extractResourceIdFromUrl(card.coverUrl) ? `resource:${extractResourceIdFromUrl(card.coverUrl)}` : "");
    if (storageKey && host?.media?.getMediaBlob) {
      blob = await host.media.getMediaBlob(storageKey);
    }
    const rid = extractResourceIdFromStorageKey(storageKey) || extractResourceIdFromUrl(card.coverUrl);
    if (!blob && rid && host?.api?.getBlob) {
      blob = await host.api.getBlob(`/resources/${encodeURIComponent(rid)}/file`);
    }
    if (!blob) return null;
    if (typeof createImageBitmap === "function") {
      return await createImageBitmap(blob);
    }
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("无法导出证明画面 PNG"));
    }, "image/png");
  });
}

export async function renderWeChatProofSlides({
  host,
  canvasDoc,
  siblingCanvases = [],
  bible = null,
  evaluation,
  width = 1080,
  height = 1920,
}) {
  const workTitle = bible?.title?.trim() || canvasDoc?.title?.trim() || "未命名微短剧";
  const episodes = Array.isArray(siblingCanvases) && siblingCanvases.length
    ? siblingCanvases
    : [{ canvasId: canvasDoc?.id || "", title: canvasDoc?.title || workTitle }];
  const cards = evaluation?.subjectAudit?.cards || [];
  const nodes = Array.isArray(canvasDoc?.nodes) ? canvasDoc.nodes : [];
  const promptNodes = nodes
    .filter((n) => n && ["image", "video", "text", "script", "markdown"].includes(n.type) && n.metadata?.workflowKind !== "character")
    .map((n) => ({
      title: n.title || n.type,
      model: n.metadata?.model || "",
      prompt: String(
        n.metadata?.prompt ||
          n.metadata?.content ||
          (Array.isArray(n.metadata?.storyboard?.rows)
            ? n.metadata.storyboard.rows
                .slice(0, 2)
                .map((r) => r?.dialogue || r?.plotDescription || r?.visualPrompt || "")
                .filter(Boolean)
                .join(" / ")
            : ""),
      ).trim(),
    }))
    .filter((item) => item.prompt.length > 0)
    .slice(0, 5);
  const modelsUsed = [...new Set(nodes.map((n) => String(n?.metadata?.model || "").trim()).filter(Boolean))];
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, "0");
  const generatedAt = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;

  // 如实展示实测规格：未知时不捏造默认 1080×1920 / 含完整音轨 / 00:00。
  const durationDisplay = evaluation?.durationMs > 0 ? formatDurationClock(evaluation.durationMs) : "时长待检测";
  const resolutionDisplay =
    evaluation?.width > 0 && evaluation?.height > 0 ? `${evaluation.width}×${evaluation.height}` : "分辨率待核验";
  const audioDisplay =
    evaluation?.hasAudio === true ? "含完整音轨" : evaluation?.hasAudio === false ? "无音轨" : "音轨待核验";

  const makeSlide = () => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return { canvas, ctx: canvas.getContext("2d") };
  };

  // Slide 1: Work overview & tool provenance
  const s1 = makeSlide();
  drawBaseFrame(
    s1.ctx,
    width,
    height,
    "STEP 1 / 4 · 作品与创作工具证明",
    workTitle,
    `微信短剧 12-01 AI 制作证明 · ${generatedAt}`,
  );
  const metaRows = [
    ["创作平台", "BeefTV AI 视听创作工作台（beeftv.cn）"],
    ["剧集规模", `共 ${episodes.length} 集 · 当前集实测 ${durationDisplay}`],
    ["成片规格", `${resolutionDisplay} · ${audioDisplay}`],
    ["主体卡资产", `${cards.length} 张关联主体卡（${cards.filter((c) => c.locked).length} 张已定稿锁定）`],
    ["设定集版本", bible?.revision ? `v${bible.revision}${bible.locked ? "（已定稿锁定）" : ""}` : "已按画布分镜设定制作"],
    ["调用 AI 模型", modelsUsed.length ? modelsUsed.slice(0, 4).join(" / ") : "BeefTV 本地工作流"],
  ];
  let y = 470;
  for (const [k, v] of metaRows) {
    drawRoundedRect(s1.ctx, 72, y, width - 144, 152, 20);
    s1.ctx.fillStyle = "rgba(255,255,255,0.06)";
    s1.ctx.fill();
    s1.ctx.strokeStyle = "rgba(148,163,184,0.22)";
    s1.ctx.lineWidth = 2;
    s1.ctx.stroke();

    s1.ctx.font = `600 26px ${FONT_STACK}`;
    s1.ctx.fillStyle = "#7dd3fc";
    s1.ctx.fillText(k, 108, y + 54);

    s1.ctx.font = `500 32px ${FONT_STACK}`;
    s1.ctx.fillStyle = "#f8fafc";
    const valLines = wrapLines(s1.ctx, v, width - 216, 2);
    valLines.forEach((line, idx) => s1.ctx.fillText(line, 108, y + 102 + idx * 40));
    y += 180;
  }

  // Slide 2: Subject Cards with REAL portraits & version locks
  const s2 = makeSlide();
  drawBaseFrame(
    s2.ctx,
    width,
    height,
    "STEP 2 / 4 · 主体卡资产与版本锁实拍",
    "角色 / 场景 / 道具原创设定",
    `当前剧集共关联 ${cards.length} 张主体卡，以下展示核心资产定妆原图与版本`,
  );
  const topCards = cards.slice(0, 4);
  if (topCards.length === 0) {
    drawRoundedRect(s2.ctx, 72, 480, width - 144, 240, 24);
    s2.ctx.fillStyle = "rgba(255,255,255,0.05)";
    s2.ctx.fill();
    s2.ctx.font = `500 34px ${FONT_STACK}`;
    s2.ctx.fillStyle = "#cbd5e1";
    s2.ctx.fillText("当前画布未单独绑定主体卡，角色与场景设定记录在", 112, 580);
    s2.ctx.fillText("分镜提示词与创作设定集中（见下一页溯源链）。", 112, 636);
  } else {
    const bitmaps = await Promise.all(topCards.map((card) => loadImageFromCard(host, card)));
    let cy = 460;
    topCards.forEach((card, idx) => {
      drawRoundedRect(s2.ctx, 72, cy, width - 144, 290, 22);
      s2.ctx.fillStyle = "rgba(255,255,255,0.06)";
      s2.ctx.fill();
      s2.ctx.strokeStyle = "rgba(148,163,184,0.22)";
      s2.ctx.lineWidth = 2;
      s2.ctx.stroke();

      const imgX = 100;
      const imgY = cy + 25;
      const imgW = 190;
      const imgH = 240;
      s2.ctx.save();
      drawRoundedRect(s2.ctx, imgX, imgY, imgW, imgH, 16);
      s2.ctx.clip();
      s2.ctx.fillStyle = "#1e293b";
      s2.ctx.fillRect(imgX, imgY, imgW, imgH);
      const bmp = bitmaps[idx];
      if (bmp) {
        const scale = Math.max(imgW / bmp.width, imgH / bmp.height);
        const dw = bmp.width * scale;
        const dh = bmp.height * scale;
        s2.ctx.drawImage(bmp, imgX + (imgW - dw) / 2, imgY + (imgH - dh) / 2, dw, dh);
        if (typeof bmp.close === "function") bmp.close();
      } else {
        s2.ctx.font = `600 28px ${FONT_STACK}`;
        s2.ctx.fillStyle = "#64748b";
        s2.ctx.fillText("文字设定", imgX + 36, imgY + 130);
      }
      s2.ctx.restore();

      const textX = 324;
      const textW = width - 72 - textX - 28;
      const catLabel = card.category === "environment" ? "场景卡" : card.category === "prop" ? "道具卡" : "角色卡";
      const badge = `${catLabel} · ${card.versionLabel || `v${card.version}`}${card.locked ? " · 已锁定" : ""}${card.projectExclusive ? " · 本项目专属" : ""}`;
      s2.ctx.font = `700 38px ${FONT_STACK}`;
      s2.ctx.fillStyle = "#f8fafc";
      s2.ctx.fillText(wrapLines(s2.ctx, card.title, textW, 1)[0] || card.title, textX, cy + 74);

      s2.ctx.font = `600 24px ${FONT_STACK}`;
      s2.ctx.fillStyle = "#fbbf24";
      s2.ctx.fillText(badge, textX, cy + 120);

      const preferredKeys = ["role", "appearance", "clothing", "description", "material", "lighting", "consistencyPrompt"];
      const descParts = [];
      const seenValues = new Set();
      const pushVal = (v) => {
        if (typeof v !== "string") return;
        const trimmed = v.trim();
        if (!trimmed || seenValues.has(trimmed)) return;
        seenValues.add(trimmed);
        descParts.push(trimmed);
      };
      if (card.definition && typeof card.definition === "object") {
        for (const k of preferredKeys) pushVal(card.definition[k]);
        if (descParts.length === 0) {
          for (const [k, v] of Object.entries(card.definition)) {
            if (/^voice/i.test(k) || k === "aliases") continue;
            pushVal(v);
            if (descParts.length >= 4) break;
          }
        }
      }
      const desc = descParts.join("；");
      s2.ctx.font = `400 26px ${FONT_STACK}`;
      s2.ctx.fillStyle = "#cbd5e1";
      const descLines = wrapLines(s2.ctx, desc || "已录入主体一致性设定与参考图。", textW, 3);
      descLines.forEach((line, li) => s2.ctx.fillText(line, textX, cy + 168 + li * 38));
      cy += 318;
    });
  }

  // Slide 3: Storyboard prompts & model provenance chain
  const s3 = makeSlide();
  drawBaseFrame(
    s3.ctx,
    width,
    height,
    "STEP 3 / 4 · 分镜提示词与 AI 生成溯源",
    "真实分镜脚本与模型调用链",
    `从当前画布直接提取真实节点提示词，佐证原创 AI 生产过程`,
  );
  let py = 460;
  const shownPrompts = promptNodes.length
    ? promptNodes
    : [{ title: workTitle, model: modelsUsed[0] || "BeefTV", prompt: bible?.logline || "由创作者在 BeefTV 画布编排分镜并生成。" }];
  for (const item of shownPrompts) {
    drawRoundedRect(s3.ctx, 72, py, width - 144, 224, 20);
    s3.ctx.fillStyle = "rgba(255,255,255,0.06)";
    s3.ctx.fill();
    s3.ctx.strokeStyle = "rgba(148,163,184,0.2)";
    s3.ctx.lineWidth = 2;
    s3.ctx.stroke();

    s3.ctx.font = `700 30px ${FONT_STACK}`;
    s3.ctx.fillStyle = "#7dd3fc";
    const header = item.model ? `${item.title}  [${item.model}]` : item.title;
    s3.ctx.fillText(wrapLines(s3.ctx, header, width - 216, 1)[0] || header, 108, py + 54);

    s3.ctx.font = `400 26px ${FONT_STACK}`;
    s3.ctx.fillStyle = "#e2e8f0";
    const lines = wrapLines(s3.ctx, item.prompt, width - 216, 3);
    lines.forEach((line, idx) => s3.ctx.fillText(line, 108, py + 104 + idx * 38));
    py += 250;
  }

  // Slide 4: Compliance badge & original production statement
  const s4 = makeSlide();
  drawBaseFrame(
    s4.ctx,
    width,
    height,
    "STEP 4 / 4 · 合规标识与原创制作声明",
    "上线前自查摘要 & 成片实拍衔接",
    "后续画面将直接衔接本集真实成片片段，供审核人员核验画面一致性",
  );
  const summaryCards = [
    [
      "显式 AI 标识状态",
      evaluation?.admissionChecks?.find((c) => c.id === "ai_label")?.severity === "pass"
        ? `已添加本地显著角标「${evaluation?.targetVideo?.aiLabelText || "AI生成"}」`
        : "创作者已阅知 AI 标识规范，请在提交正片确认角落标识完整清晰",
    ],
    [
      "合规与工艺自查",
      `合规红线 ${evaluation?.summary?.redCount ?? 0} 项 · 建议 ${evaluation?.summary?.yellowCount ?? 0} 项 · 主体卡漂移镜头 ${evaluation?.subjectAudit?.staleShots?.length ?? 0} 个`,
    ],
    [
      "原创制作与权利声明",
      "本作品由创作者使用 BeefTV 原创编剧、角色定妆与 AI 分镜工具链生成，非搬运剪辑他人影视作品；最终合规责任与权属由出品方依法承担。",
    ],
  ];
  let sy = 490;
  for (const [heading, body] of summaryCards) {
    drawRoundedRect(s4.ctx, 72, sy, width - 144, 260, 22);
    s4.ctx.fillStyle = "rgba(255,255,255,0.06)";
    s4.ctx.fill();
    s4.ctx.strokeStyle = "rgba(56,189,248,0.28)";
    s4.ctx.lineWidth = 2;
    s4.ctx.stroke();

    s4.ctx.font = `700 34px ${FONT_STACK}`;
    s4.ctx.fillStyle = "#38bdf8";
    s4.ctx.fillText(heading, 108, sy + 64);

    s4.ctx.font = `400 30px ${FONT_STACK}`;
    s4.ctx.fillStyle = "#f1f5f9";
    const lines = wrapLines(s4.ctx, body, width - 216, 4);
    lines.forEach((line, idx) => s4.ctx.fillText(line, 108, sy + 120 + idx * 44));
    sy += 296;
  }

  return Promise.all([s1, s2, s3, s4].map((item) => canvasToPngBlob(item.canvas)));
}
