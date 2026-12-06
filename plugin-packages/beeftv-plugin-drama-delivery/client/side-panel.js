// 微短剧合规体检与发行交付画布侧栏组件（暗/亮主题兼容、零嵌套滚动、切换画布自动重置状态）。

import {
  PLATFORM_PRESETS,
  SHOT_FAILURE_REASONS,
  buildComplianceDeliveryReportMarkdown,
  buildHongguo13ItemDraft,
  evaluateComplianceAndCraft,
  formatDurationClock,
} from "./compliance-engine.js";
import {
  focusCanvasNode,
  loadDeliveryContext,
  notifyHost,
  resolveExportIgnoredRedIds,
  runOmniDirectorReview,
  saveBlobWithHost,
  synthesizeAndSaveWeChatProofVideo,
} from "./host-adapter.js";
import { renderOmniReviewSection } from "./omni-review-section.js";
import { renderWeChatProofSlides } from "./proof-slides.js";

function sanitizeFilenamePart(name) {
  return String(name || "微短剧").replace(/[/\\:*?"<>|]/g, "_");
}

function severityStyle(severity) {
  if (severity === "red") {
    return {
      border: "1px solid rgba(239, 68, 68, 0.42)",
      background: "rgba(239, 68, 68, 0.08)",
      badgeBg: "rgba(239, 68, 68, 0.16)",
      badgeText: "#ef4444",
      label: "红线",
    };
  }
  if (severity === "yellow") {
    return {
      border: "1px solid rgba(245, 158, 11, 0.4)",
      background: "rgba(245, 158, 11, 0.08)",
      badgeBg: "rgba(245, 158, 11, 0.16)",
      badgeText: "#f59e0b",
      label: "建议",
    };
  }
  if (severity === "manual") {
    return {
      border: "1px solid rgba(59, 130, 246, 0.36)",
      background: "rgba(59, 130, 246, 0.08)",
      badgeBg: "rgba(59, 130, 246, 0.16)",
      badgeText: "#3b82f6",
      label: "人工自证",
    };
  }
  return {
    border: "1px solid rgba(16, 185, 129, 0.35)",
    background: "rgba(16, 185, 129, 0.07)",
    badgeBg: "rgba(16, 185, 129, 0.16)",
    badgeText: "#10b981",
    label: "通过",
  };
}

export function createDramaDeliveryPanel(React, host) {
  const h = React.createElement;

  return function DramaDeliveryPanel({ canvasId }) {
    const [platform, setPlatform] = React.useState("wechat-drama");
    const [loading, setLoading] = React.useState(false);
    const [busyAction, setBusyAction] = React.useState("");
    const [error, setError] = React.useState("");
    const [ctxData, setCtxData] = React.useState(null);
    const [selectedVideoId, setSelectedVideoId] = React.useState("");
    const [ignoreWarnings, setIgnoreWarnings] = React.useState(false);
    const [manualConfirmations, setManualConfirmations] = React.useState({
      nrtaFilingConfirmed: false,
      rightsConfirmed: false,
      proofVideoExported: false,
    });
    const [proofSummary, setProofSummary] = React.useState("");
    const [omniReview, setOmniReview] = React.useState(null);
    const [omniError, setOmniError] = React.useState("");
    const [defectNotes, setDefectNotes] = React.useState([]);
    const [selectedDefectNodeId, setSelectedDefectNodeId] = React.useState("");
    const [selectedDefectCode, setSelectedDefectCode] = React.useState("identity");
    const [defectComment, setDefectComment] = React.useState("");

    const mountedRef = React.useRef(true);
    const refreshSeqRef = React.useRef(0);
    const omniRunSeqRef = React.useRef(0);
    const activeCanvasRef = React.useRef(canvasId);
    const activeVideoRef = React.useRef(selectedVideoId);

    React.useEffect(() => {
      activeVideoRef.current = selectedVideoId;
    }, [selectedVideoId]);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        omniRunSeqRef.current += 1;
      };
    }, []);

    const runRefresh = React.useCallback(
      async (overrideVideoId = "") => {
        if (!canvasId) return;
        const seq = ++refreshSeqRef.current;
        const targetCanvasId = canvasId;
        setLoading(true);
        setError("");
        try {
          const data = await loadDeliveryContext(host, targetCanvasId, overrideVideoId);
          if (!mountedRef.current || seq !== refreshSeqRef.current || activeCanvasRef.current !== targetCanvasId) {
            return;
          }
          setCtxData(data);
          setSelectedVideoId(data.chosenVideo?.id || "");
        } catch (err) {
          if (!mountedRef.current || seq !== refreshSeqRef.current || activeCanvasRef.current !== targetCanvasId) {
            return;
          }
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          if (mountedRef.current && seq === refreshSeqRef.current) {
            setLoading(false);
          }
        }
      },
      [canvasId],
    );

    // 切换画布时清空与上一集绑定的全部交互状态，防止跨集串台并中止在途审片循环。
    React.useEffect(() => {
      activeCanvasRef.current = canvasId;
      activeVideoRef.current = "";
      omniRunSeqRef.current += 1;
      setCtxData(null);
      setBusyAction("");
      setError("");
      setSelectedVideoId("");
      setIgnoreWarnings(false);
      setManualConfirmations({
        nrtaFilingConfirmed: false,
        rightsConfirmed: false,
        proofVideoExported: false,
      });
      setProofSummary("");
      setOmniReview(null);
      setOmniError("");
      setDefectNotes([]);
      setSelectedDefectNodeId("");
      setDefectComment("");
      void runRefresh("");
    }, [canvasId, runRefresh]);

    const evaluation = React.useMemo(() => {
      if (!ctxData) return null;
      return evaluateComplianceAndCraft({
        platform,
        canvasDoc: ctxData.canvasDoc,
        siblingCanvases: ctxData.siblingCanvases,
        bible: ctxData.bible,
        entities: ctxData.entities,
        mediaOverview: ctxData.mediaOverview,
        mediaCheck: ctxData.mediaCheck,
        mediaProbeError: ctxData.mediaProbeError,
        selectedVideoNode: ctxData.chosenVideo,
        ignoredIds: ignoreWarnings ? ["duration", "ai_label", "audio_health", "content_redlines"] : [],
        manualConfirmations,
      });
    }, [ctxData, platform, ignoreWarnings, manualConfirmations]);

    const handleSelectVideo = async (nextId) => {
      if (busyAction) return;
      omniRunSeqRef.current += 1;
      activeVideoRef.current = nextId;
      setSelectedVideoId(nextId);
      setOmniReview(null);
      setOmniError("");
      await runRefresh(nextId);
    };

    const handleRunOmniReview = async () => {
      if (!canvasId || !ctxData?.chosenVideo) {
        notifyHost(host, "请先选择需要审片的成片视频", "info");
        return;
      }
      const targetCanvasId = canvasId;
      const targetVideoId = ctxData.chosenVideo.id;
      const seq = ++omniRunSeqRef.current;
      const isStale = () =>
        !mountedRef.current ||
        activeCanvasRef.current !== targetCanvasId ||
        activeVideoRef.current !== targetVideoId ||
        omniRunSeqRef.current !== seq;

      setOmniError("");
      setBusyAction("正在准备 AI 导演审片（同时看画面与听音轨）...");
      try {
        const result = await runOmniDirectorReview({
          host,
          canvasId: targetCanvasId,
          nodeId: targetVideoId,
          mediaOverview: ctxData.mediaOverview,
          isCancelled: isStale,
          onProgress: (msg) => {
            if (!isStale()) setBusyAction(msg);
          },
        });
        if (result?.cancelled || isStale()) return;
        setOmniReview(result);
        notifyHost(
          host,
          `AI 导演审片完成（${result.model}，共审 ${result.segments.length} 段）`,
          "success",
        );
      } catch (err) {
        if (isStale()) return;
        const msg = err instanceof Error ? err.message : String(err);
        setOmniError(msg);
        notifyHost(host, `AI 导演审片未完成：${msg}`, "error");
      } finally {
        if (!isStale()) setBusyAction("");
      }
    };

    const handleFocusNode = async (nodeId) => {
      if (!canvasId || !nodeId) return;
      const res = await focusCanvasNode(host, canvasId, nodeId);
      if (!res.ok) {
        notifyHost(host, `无法定位节点：${res.error || "请检查节点是否仍在画布上"}`, "info");
      }
    };

    const handleAddAiLabel = async () => {
      if (!canvasId || !ctxData?.chosenVideo) {
        notifyHost(host, "当前画布暂无可补标的成片视频节点", "info");
        return;
      }
      setBusyAction("正在 0 元本地补加「AI生成」角标...");
      try {
        const res = await host.ops.call("canvas.video.add_label", {
          canvasId,
          expectedRevision: ctxData.revision,
          nodeId: ctxData.chosenVideo.id,
          text: "AI生成",
          position: "top-right",
          style: "pill",
          scale: "md",
          opacity: 0.9,
        });
        const newNodeId = res?.resultNodeId || res?.nodeId || "";
        omniRunSeqRef.current += 1;
        setOmniReview(null);
        setOmniError("");
        notifyHost(host, "已免费本地生成带「AI生成」合规角标的新视频节点（原视频已保留）", "success");
        await runRefresh(newNodeId || selectedVideoId);
      } catch (err) {
        notifyHost(host, `补加 AI 角标失败：${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusyAction("");
      }
    };

    const handleGenerateProofVideo = async () => {
      if (!canvasId || !ctxData || !evaluation) return;
      setBusyAction("正在准备微信 12-01 AI 制作证明视频...");
      try {
        const outcome = await synthesizeAndSaveWeChatProofVideo({
          host,
          canvasId,
          ctxData,
          evaluation,
          renderSlides: renderWeChatProofSlides,
          onProgress: (msg) => setBusyAction(msg),
        });
        if (outcome.status === "cancelled") {
          notifyHost(host, "已取消保存微信 12-01 证明视频（合规状态未变更）", "info");
          return;
        }
        setProofSummary(outcome.summary);
        setManualConfirmations((prev) => ({ ...prev, proofVideoExported: true }));
        notifyHost(host, `微信 12-01 证明视频已导出：${outcome.filename}`, "success");
      } catch (err) {
        notifyHost(host, `生成证明视频失败：${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setBusyAction("");
      }
    };

    const handleExport13Items = async () => {
      if (!ctxData || !evaluation) return;
      const draft = buildHongguo13ItemDraft({
        canvasDoc: ctxData.canvasDoc,
        siblingCanvases: ctxData.siblingCanvases,
        bible: ctxData.bible,
        entities: ctxData.entities,
        evaluation,
      });
      const filename = `${sanitizeFilenamePart(draft.workTitle)}-红果抖音13项投稿信息表.md`;
      const blob = new Blob([draft.markdown], { type: "text/markdown;charset=utf-8" });
      const status = await saveBlobWithHost(host, filename, blob);
      if (status !== "cancelled") {
        notifyHost(host, `已导出 13 项投稿信息草稿：${filename}`, "success");
      }
    };

    const handleExportReport = async () => {
      if (!ctxData || !evaluation) return;
      // 只要当前存在未解决红线并执行导出，一律如实记录全部被忽略红线项，不依赖是否预先勾选复选框。
      const ignoredRedIds = resolveExportIgnoredRedIds(evaluation);
      const md = buildComplianceDeliveryReportMarkdown({
        canvasDoc: ctxData.canvasDoc,
        siblingCanvases: ctxData.siblingCanvases,
        bible: ctxData.bible,
        evaluation,
        ignoredRedIds,
        proofVideoSummary: proofSummary,
        shotDefectNotes: defectNotes,
        omniReview,
      });
      const workName = sanitizeFilenamePart(ctxData.bible?.title || ctxData.canvasDoc?.title || "微短剧");
      const filename = `${workName}-合规体检与发行交付报告.md`;
      const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      const status = await saveBlobWithHost(host, filename, blob);
      if (status !== "cancelled") {
        notifyHost(
          host,
          ignoredRedIds.length
            ? `已忽略 ${ignoredRedIds.length} 项提醒并导出交付报告（已如实记录忽略项）`
            : `已导出合规交付报告：${filename}`,
          "success",
        );
      }
    };

    const handleAddDefectNote = () => {
      const nodes = Array.isArray(ctxData?.canvasDoc?.nodes) ? ctxData.canvasDoc.nodes : [];
      const chosenId = selectedDefectNodeId || ctxData?.chosenVideo?.id || nodes[0]?.id || "";
      if (!chosenId) {
        notifyHost(host, "当前画布暂无可登记的镜头节点", "info");
        return;
      }
      const node = nodes.find((n) => n.id === chosenId);
      setDefectNotes((prev) => [
        ...prev,
        {
          id: `note-${Date.now()}`,
          nodeId: chosenId,
          nodeTitle: node?.title || chosenId,
          reasonCode: selectedDefectCode,
          comment: defectComment.trim(),
        },
      ]);
      setDefectComment("");
    };

    const cardBox = {
      borderRadius: 10,
      border: "1px solid var(--border-subtle, rgba(148,163,184,0.22))",
      background: "var(--surface-2, rgba(148,163,184,0.06))",
      padding: "10px 12px",
    };

    const btnStyle = (primary = false) => ({
      width: "100%",
      padding: "8px 10px",
      borderRadius: 8,
      border: primary ? "none" : "1px solid var(--border-subtle, rgba(148,163,184,0.28))",
      background: primary ? "#2563eb" : "var(--surface-1, transparent)",
      color: primary ? "#ffffff" : "inherit",
      fontSize: 12,
      fontWeight: 600,
      cursor: busyAction ? "wait" : "pointer",
      opacity: busyAction ? 0.65 : 1,
      textAlign: "center",
    });

    const renderCheckRow = (item) => {
      const st = severityStyle(item.severity);
      return h(
        "div",
        {
          key: item.id,
          style: {
            borderRadius: 8,
            border: st.border,
            background: st.background,
            padding: "8px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          },
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 } },
          h("span", { style: { fontSize: 12, fontWeight: 600 } }, item.title),
          h(
            "span",
            {
              style: {
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 6px",
                borderRadius: 999,
                background: st.badgeBg,
                color: st.badgeText,
                flexShrink: 0,
              },
            },
            st.label,
          ),
        ),
        h("div", { style: { fontSize: 12, opacity: 0.86, lineHeight: 1.45 } }, item.detail),
        h(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
          item.fixAction === "add_ai_label"
            ? h(
                "button",
                {
                  type: "button",
                  disabled: Boolean(busyAction),
                  onClick: handleAddAiLabel,
                  style: {
                    padding: "4px 8px",
                    borderRadius: 6,
                    border: "none",
                    background: "#0ea5e9",
                    color: "#ffffff",
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: "pointer",
                  },
                },
                "0元免费补加 AI生成 角标",
              )
            : null,
          item.fixAction === "generate_proof_video"
            ? h(
                "button",
                {
                  type: "button",
                  disabled: Boolean(busyAction),
                  onClick: handleGenerateProofVideo,
                  style: {
                    padding: "4px 8px",
                    borderRadius: 6,
                    border: "none",
                    background: "#2563eb",
                    color: "#ffffff",
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: "pointer",
                  },
                },
                "一键合成证明 MP4",
              )
            : null,
          item.manualKey
            ? h(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: Boolean(manualConfirmations[item.manualKey]),
                  onChange: (e) =>
                    setManualConfirmations((prev) => ({ ...prev, [item.manualKey]: e.target.checked })),
                }),
                "我已核实并确认本项",
              )
            : null,
          item.nodeId
            ? h(
                "button",
                {
                  type: "button",
                  onClick: () => handleFocusNode(item.nodeId),
                  style: {
                    padding: "3px 8px",
                    borderRadius: 6,
                    border: "1px solid var(--border-subtle, rgba(148,163,184,0.35))",
                    background: "transparent",
                    color: "inherit",
                    fontSize: 11,
                    cursor: "pointer",
                  },
                },
                "定位节点",
              )
            : null,
        ),
      );
    };

    const mediaNodes = (ctxData?.canvasDoc?.nodes || []).filter(
      (n) => n && ["image", "video", "audio"].includes(n.type),
    );

    return h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          gap: 12,
          fontSize: 12,
          color: "var(--text-primary, inherit)",
        },
      },
      // Header + Refresh
      h(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
        h(
          "div",
          null,
          h("div", { style: { fontSize: 14, fontWeight: 700 } }, "微短剧合规与发行交付"),
          h("div", { style: { fontSize: 11, opacity: 0.72 } }, "0 元本地体检 · 剪映式不拦截提醒 · 一键出证明视频"),
        ),
        h(
          "button",
          {
            type: "button",
            disabled: loading || Boolean(busyAction),
            onClick: () => runRefresh(selectedVideoId),
            style: {
              padding: "4px 10px",
              borderRadius: 6,
              border: "1px solid var(--border-subtle, rgba(148,163,184,0.3))",
              background: "transparent",
              color: "inherit",
              fontSize: 11,
              cursor: "pointer",
            },
          },
          loading ? "检测中..." : "刷新体检",
        ),
      ),

      // Platform preset selector
      h(
        "div",
        { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 } },
        PLATFORM_PRESETS.map((preset) => {
          const active = preset.id === platform;
          return h(
            "button",
            {
              key: preset.id,
              type: "button",
              onClick: () => setPlatform(preset.id),
              style: {
                padding: "6px 8px",
                borderRadius: 8,
                border: active
                  ? "1px solid #3b82f6"
                  : "1px solid var(--border-subtle, rgba(148,163,184,0.24))",
                background: active ? "rgba(59,130,246,0.14)" : "transparent",
                color: "inherit",
                fontSize: 12,
                fontWeight: active ? 700 : 500,
                cursor: "pointer",
              },
            },
            preset.shortLabel,
          );
        }),
      ),

      // Target video picker
      ctxData?.videos?.length
        ? h(
            "div",
            { style: cardBox },
            h("div", { style: { fontSize: 11, opacity: 0.75, marginBottom: 4 } }, "检查目标成片视频"),
            h(
              "select",
              {
                value: selectedVideoId,
                disabled: loading || Boolean(busyAction),
                onChange: (e) => handleSelectVideo(e.target.value),
                style: {
                  width: "100%",
                  padding: "5px 8px",
                  borderRadius: 6,
                  border: "1px solid var(--border-subtle, rgba(148,163,184,0.3))",
                  background: "var(--surface-1, transparent)",
                  color: "inherit",
                  fontSize: 12,
                },
              },
              ctxData.videos.map((v) =>
                h(
                  "option",
                  { key: v.id, value: v.id },
                  `${v.title}${v.durationMs ? ` (${formatDurationClock(v.durationMs)})` : ""}${v.hasDerivedAiLabel || v.aiLabelText ? " · 已带标" : ""}`,
                ),
              ),
            ),
          )
        : null,

      ctxData?.siblingWarning
        ? h(
            "div",
            {
              style: {
                padding: "6px 10px",
                borderRadius: 8,
                background: "rgba(245,158,11,0.1)",
                border: "1px solid rgba(245,158,11,0.35)",
                fontSize: 11,
              },
            },
            `同项目剧集列表读取未完成（${ctxData.siblingWarning}），当前仅按本集统计。`,
          )
        : null,

      busyAction
        ? h(
            "div",
            {
              style: {
                padding: "8px 10px",
                borderRadius: 8,
                background: "rgba(59,130,246,0.12)",
                border: "1px solid rgba(59,130,246,0.35)",
                fontSize: 12,
                fontWeight: 600,
              },
            },
            busyAction,
          )
        : null,

      error
        ? h(
            "div",
            {
              style: {
                padding: "8px 10px",
                borderRadius: 8,
                background: "rgba(239,68,68,0.12)",
                border: "1px solid rgba(239,68,68,0.35)",
                fontSize: 12,
              },
            },
            `加载失败：${error}`,
          )
        : null,

      // Summary strip
      evaluation
        ? h(
            "div",
            { style: { ...cardBox, display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6, textAlign: "center" } },
            h(
              "div",
              null,
              h("div", { style: { fontSize: 15, fontWeight: 700, color: "#ef4444" } }, String(evaluation.summary.redCount)),
              h("div", { style: { fontSize: 11, opacity: 0.72 } }, "红线"),
            ),
            h(
              "div",
              null,
              h("div", { style: { fontSize: 15, fontWeight: 700, color: "#f59e0b" } }, String(evaluation.summary.yellowCount)),
              h("div", { style: { fontSize: 11, opacity: 0.72 } }, "建议"),
            ),
            h(
              "div",
              null,
              h("div", { style: { fontSize: 15, fontWeight: 700, color: "#3b82f6" } }, String(evaluation.summary.manualCount)),
              h("div", { style: { fontSize: 11, opacity: 0.72 } }, "自证"),
            ),
            h(
              "div",
              null,
              h("div", { style: { fontSize: 15, fontWeight: 700, color: "#10b981" } }, String(evaluation.summary.passCount)),
              h("div", { style: { fontSize: 11, opacity: 0.72 } }, "通过"),
            ),
          )
        : null,

      // Section 1: Compliance Admission Checklist
      evaluation
        ? h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 6 } },
            h("div", { style: { fontSize: 12, fontWeight: 700 } }, "一、合规准入单（官方规范自查）"),
            evaluation.admissionChecks.map(renderCheckRow),
          )
        : null,

      // Section 2: Craft Consistency Checklist
      evaluation
        ? h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 6 } },
            h("div", { style: { fontSize: 12, fontWeight: 700 } }, "二、制作工艺单（主体卡与设定集一致）"),
            evaluation.craftChecks.map(renderCheckRow),
          )
        : null,

      // Section 2.5: On-demand AI Director Review (Omni video + audio critique)
      ctxData?.chosenVideo
        ? renderOmniReviewSection(h, {
            cardBox,
            btnStyle,
            busyAction,
            omniReview,
            omniError,
            onRunOmniReview: handleRunOmniReview,
          })
        : null,

      // Section 3: 7-code shot defect recorder
      ctxData
        ? h(
            "div",
            { style: { ...cardBox, display: "flex", flexDirection: "column", gap: 6 } },
            h("div", { style: { fontSize: 12, fontWeight: 700 } }, "三、单镜返工登记（7 类标准缺陷原因码）"),
            h(
              "div",
              { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 } },
              h(
                "select",
                {
                  value: selectedDefectNodeId || ctxData.chosenVideo?.id || "",
                  onChange: (e) => setSelectedDefectNodeId(e.target.value),
                  style: {
                    padding: "4px 6px",
                    borderRadius: 6,
                    border: "1px solid var(--border-subtle, rgba(148,163,184,0.3))",
                    background: "var(--surface-1, transparent)",
                    color: "inherit",
                    fontSize: 11,
                  },
                },
                mediaNodes.length
                  ? mediaNodes.map((n) => h("option", { key: n.id, value: n.id }, n.title || n.id))
                  : h("option", { value: "" }, "暂无媒体镜头"),
              ),
              h(
                "select",
                {
                  value: selectedDefectCode,
                  onChange: (e) => setSelectedDefectCode(e.target.value),
                  style: {
                    padding: "4px 6px",
                    borderRadius: 6,
                    border: "1px solid var(--border-subtle, rgba(148,163,184,0.3))",
                    background: "var(--surface-1, transparent)",
                    color: "inherit",
                    fontSize: 11,
                  },
                },
                SHOT_FAILURE_REASONS.map((r) => h("option", { key: r.code, value: r.code }, r.label)),
              ),
            ),
            h(
              "div",
              { style: { display: "flex", gap: 6 } },
              h("input", {
                type: "text",
                value: defectComment,
                onChange: (e) => setDefectComment(e.target.value),
                placeholder: "补充返工备注（如 00:08 眼镜反光穿帮）",
                style: {
                  flex: 1,
                  padding: "4px 8px",
                  borderRadius: 6,
                  border: "1px solid var(--border-subtle, rgba(148,163,184,0.3))",
                  background: "var(--surface-1, transparent)",
                  color: "inherit",
                  fontSize: 11,
                },
              }),
              h(
                "button",
                {
                  type: "button",
                  onClick: handleAddDefectNote,
                  style: {
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: "1px solid var(--border-subtle, rgba(148,163,184,0.3))",
                    background: "transparent",
                    color: "inherit",
                    fontSize: 11,
                    cursor: "pointer",
                  },
                },
                "记入返工单",
              ),
            ),
            defectNotes.length
              ? h(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: 4 } },
                  defectNotes.map((n) => {
                    const reason = SHOT_FAILURE_REASONS.find((r) => r.code === n.reasonCode);
                    return h(
                      "div",
                      {
                        key: n.id,
                        style: {
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 11,
                          padding: "4px 6px",
                          borderRadius: 6,
                          background: "rgba(148,163,184,0.1)",
                        },
                      },
                      h("span", null, `[${reason?.label || n.reasonCode}] ${n.nodeTitle}${n.comment ? `：${n.comment}` : ""}`),
                      h(
                        "button",
                        {
                          type: "button",
                          onClick: () => setDefectNotes((prev) => prev.filter((x) => x.id !== n.id)),
                          style: {
                            border: "none",
                            background: "transparent",
                            color: "#ef4444",
                            cursor: "pointer",
                            fontSize: 11,
                          },
                        },
                        "移除",
                      ),
                    );
                  }),
                )
              : null,
          )
        : null,

      // Section 4: Delivery & Export actions (Jianying-style non-blocking)
      evaluation
        ? h(
            "div",
            { style: { ...cardBox, display: "flex", flexDirection: "column", gap: 8 } },
            h("div", { style: { fontSize: 12, fontWeight: 700 } }, "四、发行交付包导出（不拦截用户导出）"),
            evaluation.summary.redCount > 0
              ? h(
                  "label",
                  {
                    style: {
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 6,
                      fontSize: 11,
                      padding: "6px 8px",
                      borderRadius: 6,
                      background: "rgba(245,158,11,0.12)",
                      cursor: "pointer",
                    },
                  },
                  h("input", {
                    type: "checkbox",
                    checked: ignoreWarnings,
                    onChange: (e) => setIgnoreWarnings(e.target.checked),
                  }),
                  `我已知悉上述 ${evaluation.summary.redCount} 项红线提醒，选择忽略提醒并继续导出交付包（报告将如实记录忽略项）`,
                )
              : null,
            h(
              "button",
              {
                type: "button",
                disabled: Boolean(busyAction),
                onClick: handleGenerateProofVideo,
                style: btnStyle(true),
              },
              "合成微信 12-01 AI 制作证明视频 (.mp4)",
            ),
            h(
              "button",
              {
                type: "button",
                disabled: Boolean(busyAction),
                onClick: handleExport13Items,
                style: btnStyle(false),
              },
              "导出红果 / 抖音 13 项投稿信息表 (.md)",
            ),
            h(
              "button",
              {
                type: "button",
                disabled: Boolean(busyAction),
                onClick: handleExportReport,
                style: btnStyle(false),
              },
              evaluation.summary.redCount > 0
                ? "忽略提醒，导出合规交付报告 (.md)"
                : "导出合规体检与交付报告 (.md)",
            ),
            proofSummary
              ? h("div", { style: { fontSize: 11, color: "#10b981", lineHeight: 1.4 } }, proofSummary)
              : null,
          )
        : null,

      // Honest official disclaimer
      h(
        "div",
        { style: { fontSize: 11, opacity: 0.72, lineHeight: 1.5, paddingBottom: 8 } },
        "说明：仅提供上线前本地合规自查、主体卡版本溯源与提交材料整理，不替代平台或主管部门正式审核，不承诺或虚构“红果 S/S+ 级”等非官方评级。",
      ),
    );
  };
}
