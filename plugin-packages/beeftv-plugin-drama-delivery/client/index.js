// BeefTV 官方开源插件：微短剧合规与发行交付（入口装配层）
// 职责：通过真实 BeefTVPluginHost.contribute(...) 注册 canvas.sidePanel、timeline.toolbar、timeline.export 与 app.command。

import {
  buildComplianceDeliveryReportMarkdown,
  evaluateComplianceAndCraft,
} from "./compliance-engine.js";
import {
  loadDeliveryContext,
  notifyHost,
  resolveExportIgnoredRedIds,
  saveBlobWithHost,
} from "./host-adapter.js";
import { createDramaDeliveryPanel } from "./side-panel.js";

function sanitizeFilenamePart(name) {
  return String(name || "微短剧").replace(/[/\\:*?"<>|]/g, "_");
}

export async function exportComplianceReportForCanvas(host, canvasId, { timeline = null, platform = "wechat-drama" } = {}) {
  const ctxData = await loadDeliveryContext(host, canvasId, "");
  const evaluation = evaluateComplianceAndCraft({
    platform,
    canvasDoc: ctxData.canvasDoc,
    siblingCanvases: ctxData.siblingCanvases,
    bible: ctxData.bible,
    entities: ctxData.entities,
    mediaOverview: ctxData.mediaOverview,
    mediaCheck: ctxData.mediaCheck,
    mediaProbeError: ctxData.mediaProbeError,
    selectedVideoNode: ctxData.chosenVideo,
    timeline,
  });
  const ignoredRedIds = resolveExportIgnoredRedIds(evaluation);
  const md = buildComplianceDeliveryReportMarkdown({
    canvasDoc: ctxData.canvasDoc,
    siblingCanvases: ctxData.siblingCanvases,
    bible: ctxData.bible,
    evaluation,
    ignoredRedIds,
  });
  const title = sanitizeFilenamePart(ctxData.bible?.title || ctxData.canvasDoc?.title || "微短剧");
  const filename = `${title}-合规体检与发行交付报告.md`;
  const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
  const status = await saveBlobWithHost(host, filename, blob);
  return { status, filename, evaluation, ignoredRedIds };
}

export function activate(host) {
  const React = host?.React || host?.ui?.React;
  const contribute = typeof host?.contribute === "function" ? host.contribute.bind(host) : null;
  const disposables = [];

  if (React && contribute) {
    const DramaDeliveryPanel = createDramaDeliveryPanel(React, host);

    disposables.push(
      contribute("canvas.sidePanel", {
        id: "drama-delivery-panel",
        title: "发行交付",
        order: 40,
        component: DramaDeliveryPanel,
      }),
    );

    disposables.push(
      contribute("timeline.toolbar", {
        id: "drama-precheck-shortcut",
        label: "过审体检",
        title: "运行 0 元本地微短剧合规自查并查看红线/建议汇总",
        order: 60,
        onClick: async (ctx) => {
          const canvasId = ctx?.projectId || ctx?.canvasId || host.context?.getCanvasId?.();
          if (!canvasId) {
            notifyHost(host, "请先打开画布后再运行过审体检", "info");
            return;
          }
          try {
            const ctxData = await loadDeliveryContext(host, canvasId, "");
            const evaluation = evaluateComplianceAndCraft({
              platform: "wechat-drama",
              canvasDoc: ctxData.canvasDoc,
              siblingCanvases: ctxData.siblingCanvases,
              bible: ctxData.bible,
              entities: ctxData.entities,
              mediaOverview: ctxData.mediaOverview,
              mediaCheck: ctxData.mediaCheck,
              mediaProbeError: ctxData.mediaProbeError,
              selectedVideoNode: ctxData.chosenVideo,
              timeline: ctx?.timeline || null,
            });
            notifyHost(
              host,
              `过审自查完成：红线 ${evaluation.summary.redCount} 项、建议 ${evaluation.summary.yellowCount} 项、过时镜头 ${evaluation.subjectAudit.staleShots.length} 个。可在右侧「发行交付」面板一键补标或合成微信证明视频。`,
              "info",
            );
          } catch (err) {
            notifyHost(host, `过审体检失败：${err instanceof Error ? err.message : String(err)}`, "error");
          }
        },
      }),
    );

    disposables.push(
      contribute("timeline.export", {
        id: "drama-compliance-bundle-export",
        label: "导出微短剧合规交付包 (.md)",
        description: "0 元本地导出合规准入单、制作工艺单与红果 13 项草稿摘要（不拦截导出）",
        order: 55,
        onExport: async (ctx) => {
          const canvasId = ctx?.projectId || ctx?.canvasId || host.context?.getCanvasId?.();
          if (!canvasId) return;
          const result = await exportComplianceReportForCanvas(host, canvasId, {
            timeline: ctx?.timeline || null,
            platform: "wechat-drama",
          });
          if (result.status !== "cancelled") {
            notifyHost(
              host,
              result.ignoredRedIds.length
                ? `已导出合规交付报告（含 ${result.ignoredRedIds.length} 项红线忽略记录）：${result.filename}`
                : `已导出合规交付报告：${result.filename}`,
              "success",
            );
          }
        },
      }),
    );

    disposables.push(
      contribute("app.command", {
        id: "drama-delivery-export-report",
        title: "微短剧发行交付：导出当前画布合规报告",
        subtitle: "在当前画布运行 0 元合规体检并导出 Markdown 报告（剪映式非拦截）",
        keywords: ["微短剧", "合规", "过审", "微信", "红果", "抖音", "发行"],
        handler: async () => {
          const canvasId = host.context?.getCanvasId?.();
          if (!canvasId) {
            notifyHost(host, "请先进入一个画布项目后再运行微短剧合规体检", "info");
            return;
          }
          const result = await exportComplianceReportForCanvas(host, canvasId, {
            platform: "wechat-drama",
          });
          if (result.status !== "cancelled") {
            notifyHost(host, `已导出：${result.filename}`, "success");
          }
        },
      }),
    );
  }

  return () => {
    for (const dispose of disposables) {
      try {
        if (typeof dispose === "function") dispose();
        else dispose?.dispose?.();
      } catch {
        // ignore
      }
    }
  };
}
