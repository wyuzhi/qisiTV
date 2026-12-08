// 按需触发的「AI 导演音画审片（Omni）」侧栏区块（绝不在打开面板时自动发起付费调用）。

import { formatDurationClock } from "./compliance-engine.js";

export function renderOmniReviewSection(h, {
  cardBox,
  btnStyle,
  busyAction,
  omniReview,
  omniError,
  onRunOmniReview,
}) {
  return h(
    "div",
    { style: { ...cardBox, display: "flex", flexDirection: "column", gap: 8 } },
    h(
      "div",
      { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 } },
      h("div", { style: { fontSize: 12, fontWeight: 700 } }, "AI 导演音画审片（Omni）"),
      omniReview?.model
        ? h("span", { style: { fontSize: 11, opacity: 0.72 } }, omniReview.model)
        : null,
    ),
    h(
      "div",
      { style: { fontSize: 11, opacity: 0.78, lineHeight: 1.45 } },
      "按 ≤12 秒自动分段同时看画面和听音轨，揪出声画不符、道具穿帮、音效缺失、字幕遮挡与节奏拖沓（会调用当前已配置的审片模型，如 qwen3.8-omni-flash，产生少量模型费用）。",
    ),
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(busyAction),
        onClick: onRunOmniReview,
        style: btnStyle(false),
      },
      omniReview ? "重新运行 AI 导演审片（Omni）" : "一键 AI 导演审片（画面 + 音轨）",
    ),
    omniError
      ? h(
          "div",
          {
            style: {
              fontSize: 11,
              padding: "6px 8px",
              borderRadius: 6,
              background: "rgba(239,68,68,0.1)",
              border: "1px solid rgba(239,68,68,0.3)",
              lineHeight: 1.45,
            },
          },
          omniError,
        )
      : null,
    omniReview?.segments?.length
      ? h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6 } },
          omniReview.truncated
            ? h(
                "div",
                { style: { fontSize: 11, color: "#f59e0b" } },
                `已审查前 ${omniReview.segments.length} 段（00:00–${formatDurationClock(omniReview.reviewedUntilMs)} / 全片 ${formatDurationClock(omniReview.totalDurationMs)}），结果将随下方交付报告一并导出。`,
              )
            : h(
                "div",
                { style: { fontSize: 11, color: "#10b981" } },
                `已覆盖全片（共 ${omniReview.segments.length} 段），导出合规交付报告时将自动附上本段审片意见。`,
              ),
          omniReview.segments.map((seg, idx) =>
            h(
              "details",
              {
                key: `${seg.startMs}-${seg.endMs}`,
                open: idx === 0,
                style: {
                  borderRadius: 6,
                  border: "1px solid var(--border-subtle, rgba(148,163,184,0.25))",
                  padding: "6px 8px",
                },
              },
              h("summary", { style: { fontSize: 11, fontWeight: 600, cursor: "pointer" } }, `片段 ${idx + 1}（${seg.rangeLabel}）`),
              h(
                "pre",
                {
                  style: {
                    margin: "6px 0 0",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontFamily: "inherit",
                    fontSize: 11,
                    lineHeight: 1.5,
                    opacity: 0.9,
                  },
                },
                seg.observations || "（无额外问题）",
              ),
            ),
          ),
        )
      : null,
  );
}
