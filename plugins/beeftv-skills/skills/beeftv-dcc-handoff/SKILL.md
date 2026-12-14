---
name: beeftv-dcc-handoff
description: 仅限已连接本机 Blender 或 DaVinci Resolve MCP 时使用：交接 BeefTV 分镜、参考图、视频或时间线工程做 3D 预演与精剪调色，并在外部渲染后核验回收产物。不适合 BeefTV 内置时间线免费渲染交付（走 beeftv-timeline-deliver）。
---

# Blender 与达芬奇后期交接

将 BeefTV 画布里已经验收通过的视觉资产与时间线交接给本机专业 DCC 软件做 3D 预演、精剪调色与母版交付，全程尊重外部写操作确认卡并对回收成品做真实媒体核验。

## 1. 检查本机 DCC MCP 连接状态

1. 先调用 `tool_search` 检查当前会话是否已发现 `mcp__blender*` 或 `mcp__davinci*`（如 `davinci-resolve`）相关工具。
2. 若未发现对应工具，先提示用户前往「连接 Agent → 内置助手外部 MCP → 添加 MCP」选择「Blender 3D 预演与场景桥接」或「DaVinci Resolve 剪辑与调色交接」预设并测试连接：
   - **Blender**：确认本机已安装 `uv`（默认自动搜索 `~/.local/bin/uvx` 等常见目录，也可在启动命令填完整路径），并在 Blender 内启用 `blender-mcp` 插件且开启本地监听；
   - **DaVinci Resolve**：确认本机已安装 Python 3.10+ 且已在终端执行过一次 `npx davinci-resolve-mcp setup` 完成初始化，同时已启动 DaVinci Resolve Studio 并在「偏好设置 → 系统 → 常规」中开启外部脚本本地模式。

## 2. 盘点画布已确认的交付素材

1. 调用 `canvas.digest` 与 `canvas.nodes.get` 核对要交接的镜头、参考图、成片视频及实际分辨率、画幅比例、毫秒时长（`metadata.durationMs`）。
2. **只交接已就绪且用户确认通过的素材**，不把失败节点、空草稿或尚未定稿的镜头直接推入外部工程；需要打包可编辑工程或参考清单时，先用本地 `canvas.timeline.deliver`、`canvas.project.export` 或 `file.export` 落盘并核对回执。

## 3. 分步交接并严格遵守外部确认卡

1. **先读后写**：在向 Blender 或达芬奇写入任何变更前，先调用只读查询工具检查当前打开的工程名称、场景对象、时间线帧率与分辨率，确保规格与 BeefTV 素材一致。
2. **尊重确认卡，不批量盲写**：
   - **Blender 交接**：Blender MCP 默认设为「每次调用确认」。按最小变更分步执行（如先建机位/导入参考平面，再布光预演或提交渲染），每次调用前在回复中说明目标场景对象与输出路径，等待用户点击确认卡的「确认执行」；
   - **DaVinci Resolve 交接**：导入媒体、新建时间线、挂接标记或应用调色节点等写操作都会触发外部工具调用确认卡；优先新建独立时间线或独立 Bin 存放交接素材，不未经确认覆盖用户现有工程主时间线。
3. 若用户拒绝某步外部写入，立即停下并给出清晰的手动导入清单或替代方案，不绕过确认重试。

## 4. 回收产物与真实质量核验

1. 外部预演图、调色成片或母版导出完成后，用 `media.overview`、`media.inspect(mode="frames")` 与 `media.check` 核对实际画面与音轨（确认画幅、分辨率、色彩无明显断层、无首尾黑场或音画不同步）。
2. 将核验通过的产物说明清楚路径与用途，按用户要求关联回 BeefTV 画布节点继续后续生成或交付；本轮未做连续动作或音频复检的项目如实标注。
