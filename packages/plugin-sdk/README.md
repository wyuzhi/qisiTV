# `@beeftv/plugin-sdk`

BeefTV 插件开发 SDK，提供：

- `package.json` 里 `beeftv` 一段的类型（`PluginManifest`）
- 浏览器端 `activate(host)` 的完整宿主接口类型（`BeefTVPluginHost`，含 `ai`、`media`、`api`、`assets`、`utils`、`ops`、`channels`）
- 全部界面扩展位（`BeefTVSlotMap`，含时间线 `timeline.toolbar` / `timeline.export`）与宿主事件（`BeefTVEventMap`）
- 用 JS 写生成服务时的 `submit` / `query` / `models` 类型（`defineProvider`、`ProviderModule`）
- 助手端 `pi` 扩展工具定义辅助函数（`definePiExtension`、`PiExtensionAPI`）

## 快速起步（1 条命令生成骨架）

用桌面端自带的 `beeftv` CLI 直接初始化可运行、可通过校验的插件目录：

```bash
beeftv plugin init my-subtitle-tools --template timeline
beeftv plugin validate ./beeftv-plugin-my-subtitle-tools
```

可选模板：`timeline`（时间线工具栏与导出格式）、`canvas-node`（自定义画布节点与命令）、`provider`（JS 生成服务）。

## 安装类型提示

BeefTV 直接加载插件里的 JS 文件，不经过打包，因此纯 JS 插件不要在运行时 `import "@beeftv/plugin-sdk"`，而是安装为开发依赖并配合 JSDoc 使用类型补全（使用 TypeScript/打包器的插件可在构建后发布）：

```bash
npm i -D @beeftv/plugin-sdk
# 离线或未发布环境也可指向本仓库路径：
# npm i -D <BeefTV仓库路径>/packages/plugin-sdk
```

## 清单写法

插件 ID、版本、说明和作者直接取 `package.json` 的 `name`、`version`、`description`、`author`，`beeftv` 里只写 BeefTV 专属字段：

```json
{
  "name": "beeftv-plugin-sticky-note",
  "version": "0.1.0",
  "description": "在画布上放一张便签",
  "type": "module",
  "keywords": ["beeftv-plugin"],
  "beeftv": {
    "name": "画布便签",
    "client": "./client/index.js",
    "permissions": ["ui.slot", "canvas.read", "canvas.write"],
    "contributes": {
      "canvasNodes": [
        { "id": "sticky-note", "label": "画布便签", "defaultTitle": "便签", "renderer": "client", "defaultSize": { "width": 240, "height": 180 } }
      ]
    }
  }
}
```

写了不认识或放错位置的键（如 `beeftv.id`、顶层 `canvasNodes`、节点的 `type`）时，`beeftv plugin validate` 与桌面端安装都会拒绝并逐项指出修改办法。

## 扩展时间线（工具栏与自定义导出）

完整零耦合示例见仓库内 `plugin-packages/beeftv-plugin-timeline-subtitle-tools/`：

```js
/** @param {import("@beeftv/plugin-sdk").BeefTVPluginHost} host */
export function activate(host) {
  host.contribute("timeline.toolbar", {
    id: "tidy-subtitles",
    label: "字幕排版",
    onClick: (ctx) => {
      // 修改时间线自动接入 Ctrl/Cmd+Z 撤销与保存同步
      ctx.commitTimeline({ ...ctx.timeline, clips: ctx.timeline.clips });
      host.ui.notify("已更新字幕排版", "success");
    },
  });

  host.contribute("timeline.export", {
    id: "export-vtt",
    label: "导出 WebVTT (.vtt)",
    description: "导出标准 WebVTT 字幕文件",
    onExport: async (ctx) => {
      const blob = new Blob(["WEBVTT\n\n"], { type: "text/vtt;charset=utf-8" });
      await host.media?.saveBlobToDisk?.((ctx.projectTitle || "timeline") + ".vtt", blob);
    },
  });
}
```

## 用 JS 写生成服务

在清单里登记 `"providers": [{ "id": "my-service", "label": "我的服务", "capabilities": ["image"], "scopes": ["user.custom-channel"], "module": "./provider.js" }]`（支持图片、视频、音频），导出 `submit(request, ctx)`、`query(taskId, request, ctx)` 以及可选的 `models(ctx)`。完整指南见仓库内 `docs/content/docs/plugins/plugin-generation.mdx`。
