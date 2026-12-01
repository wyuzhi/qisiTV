# beeftv-plugin-timeline-subtitle-tools

BeefTV 官方时间线插件示例（100% 使用公开 `@beeftv/plugin-sdk`，零宿主私有耦合），演示如何扩展 BeefTV 内置多轨时间线：

- **`timeline.toolbar`（「字幕一键排版」）**：自动清理字幕行尾多余标点，并把超过 18 字的长字幕按字数比例自动拆分到同一轨道时间区间内；修改直接走 `ctx.commitTimeline(...)`，完整支持 `Ctrl/Cmd+Z` 撤销和保存同步。
- **`timeline.export`（「导出 WebVTT 字幕 (.vtt)」「导出纯文本口播稿 (.txt)」）**：自动挂入时间线底部「导出剪辑工程」下拉菜单，通过 `host.media.saveBlobToDisk` 调用桌面端原生保存框或浏览器下载。

## 本地试用

1. 在仓库根目录执行校验：
   ```bash
   beeftv plugin validate ./plugin-packages/beeftv-plugin-timeline-subtitle-tools
   ```
2. 打开 BeefTV 桌面端 → **插件 → 安装 → 本地目录**，选择本目录。
3. 打开任意画布的「多轨时间线」，即可在顶部工具栏看到「字幕一键排版」，在底部「导出剪辑工程」菜单里看到新增的导出格式。
