---
name: beeftv-canvas-guide
description: 回答 BeefTV 画布怎么用、快捷键、按钮入口、节点能力、提示词增强与常见排查疑问，并按需用 canvas.ui.control 帮用户聚焦节点或打开编辑面板时使用。
---

# BeefTV 画布使用与界面操作指南

当用户询问“某个功能在哪”“快捷键是什么”“怎么连线/改提示词/开提示词增强/导成片”“这个节点为什么失败”，或希望你带他去画布里某个面板操作时，按这份真实产品说明回答；凡是工具能直接代做的，征得需要后直接替用户完成，不必只口头指导。

## 1. 画布基础交互与快捷键

- **常用快捷键**（macOS 用 `⌘`，Windows/Linux 对应 `Ctrl`）：
  - `⌘F`：搜索画布节点（`Esc` 关闭搜索）
  - `⌘J`：打开 / 关闭创作助手侧栏
  - `⌘Shift+F`：进入 / 退出专注模式
  - `V`：切换区域选择 / 移动工具（空白处拖动框选多个节点）
  - `H`：切换抓手工具（拖动平移画布）；任何工具下按住空格或鼠标中键均可临时平移
  - `⌘A`：全选画布节点
  - `⌘+` / `⌘-`：放大 / 缩小画布（普通鼠标滚轮以指针位置为中心缩放，触控板保留平移）
  - `⌘1`：恢复 100% 缩放
  - `⌘0` 或 `⌘2`：适应全部节点
  - `⌘3`：适应当前选中节点
- **快速建节点与整理**：画布空白处双击或点击底部加号打开添加菜单；框选多节点后悬浮栏可对齐、等距、建分镜组、批量连接或保存为可复用工作流；底部视图控制栏的「自动整理节点」可按依赖流或媒体类型网格重排；右键空白处可「自适应整理画布」。
- **保存与历史**：`⌘S` 或左上角菜单「保存」；顶部「版本记录」可按日期预览并恢复历史版本；遇到本地与工作区资源绑定偏差可用菜单「强制覆盖保存」修复关联。

## 2. 提示词编辑、智能引用与提示词增强

- **直接改提示词与润色增强**：
  - 助手可直接用 `canvas.node.update`（改 `content`）或 `canvas.node.configure` / `canvas.nodes.configure`（批量改 `prompt`）修改图片、视频、音频节点的下次生成提示词草稿，不覆盖已有成品；修改分镜行可用 `canvas.script.row.update` 并自动同步已绑定的首帧图和视频节点。
  - 用户要“帮我润色/扩写/增强提示词”时，优先结合当前画布上游参考图（用 `media.inspect` 实看）、项目设定集与对应模型写作技能（如 `beeftv-h3-prompt`、`ai-drama-reference-art`、`seedance-clip-writer`）直接改写并写回节点。
  - 画布界面上，图片/视频节点输入框支持：放大编辑窗口、智能引用（输入 `@` 或已连线素材名/序号如 `图1`，支持 AutoLink 开关与一键引用全文），以及安装 `beeftv-plugin-prompt-optimizer` 插件后点击输入框顶部「润色」打开独立优化抽屉。
- **模型级「提示词增强」开关（参数配置）**：
  - 支持高级控制的视频模型（如 MiniMax H3 / H3 Max）节点下方「高级参数」里有「提示词增强」（`promptExpansionMode`：`balanced` 均衡 / `quality` 高质量 / `fast` 快速 / `disabled` 关闭）、「随机种子」（`seed`）、「磁带磨损」（`damageLevel`：`light` / `medium` / `heavy`），以及支持中间帧模型的「中间帧时间」（`videoMiddleFrameTime`）。这些参数均可直接用 `canvas.node.configure` / `canvas.nodes.configure` 读取（`canvas.digest`）和修改。
  - Seedream 图片模型支持 `seedreamOptimize`（`standard` 标准 / `fast` 快速）、`seedreamOutputFormat`（`png`/`jpeg`/`webp`）与 `seedreamWatermark`（`"true"`/`"false"`），同样可直接配置。
- **反推提示词**：界面上点击图片或视频节点工具栏的「反推提示词」会建出反推节点组；助手也可直接用 `media.overview` / `media.inspect` 看图/看视频后直接写出提示词并填入目标节点。

## 3. 节点类型、连线与媒体处理入口

- **连线与参考**：从一个节点拖拽连线到目标图片/视频/音频节点，并在提示词里用 `@[node:id]`（界面上显示为 `@图片1` 等胶囊）引用。视频节点的参考架支持对已连线视频一键切换「音画 / 仅声音」（不带画面人脸，仅抽音频轨道作声源参考），也可在 `canvas.node.configure` 中显式设置 `videoStartFrameNodeId`（首帧）、`videoEndFrameNodeId`（尾帧，单设即 L2V 倒推，与首帧同设即 FL2V）与 `videoMiddleFrameNodeId`（中帧）+ `videoMiddleFrameTime`。
- **视频后期工具**：
  - 免费本地抽首尾帧建图片节点：`canvas.video.extract_frames`（界面入口：视频工具栏「抽帧」）。
  - 免费音画分离：`canvas.video.separate_audio`。
  - 免费本地合规标识角标（如「AI生成」）：`canvas.video.add_label`。
  - AI 画质超分：`canvas.media.upscale`（界面入口：新建「AI超分」节点或图片/视频顶部「AI超分」）。
  - 去字幕 / 去水印 / 隐私打码：`canvas.video.smart_erase`（界面入口：视频工具栏「视频处理」）。
  - 时间线剪辑、字幕与成片导出：`canvas.timeline.deliver`（界面入口：视频/音频/图片节点右键「发送到多轨时间线」，或在视频节点打开「时间线」与「字幕」弹窗）。**加字幕时默认写入时间线可编辑字幕轨**（支持逐条改文案、调时间与「拆分为两条」），不要默认硬烧死进画面。
- **其他特色节点**：
  - **分镜脚本（`script`）**：多镜头规划与逐镜生成，助手用 `canvas.script.prepare` / `rows.append` / `row.update` / `row.remove` 全程维护。
  - **批量创作表（`batch-table`）**：适合电商批量换装和多参考图组合生图，支持最多 6 组参考图列与全局提示词。
  - **背板（`frame`）**：按场景分组归类节点，支持折叠。
  - **可复用工作流（`reusable-workflow`）**：框选跑通的节点后右键「存为可复用工作流」（或通过悬浮栏保存）即可存为模板，右上角「工作流」按钮打开模板库。

## 4. 界面带路与人机接力（`canvas.ui.control`）

当用户找不到入口、想看某个节点，或需要人工进行涂抹/手绘/镜头球微调时，主动调用 `canvas.ui.control` 帮用户把画布切过去：
- 定位/框选/缩放：`focus_node`（可附带 `openPromptPanel: true` 直接展开提示词输入面板）、`select_nodes`、`fit_view`、`set_zoom`。
- 时间线控制：`open_timeline`、`seek_timeline`（跳到指定毫秒并可选播放）、`close_timeline`。
- 直接打开界面面板（`open_panel`）：
  - 通用节点：`preview`（大图/视频预览）、`info`（节点信息）、`director`（导演台）
  - 图片节点手绘/精修接力：`mask_edit`（局部重绘涂抹）、`crop`（裁切）、`annotation`（手绘标注）、`angle`（3D 多角度）、`lighting`（打光）、`emotion`（表情调整）、`image_resize`（调整像素尺寸）
  - 视频节点：`subtitle`（字幕编辑）、`subtitle_erase`（去字幕/水印/打码弹窗）、`frames`（抽帧弹窗）
  - 文本 / 分镜 / 绘图：`text_editor`、`script_editor`、`drawing`
  - 画布全局面板：`history`（生成历史）、`style_picker`（风格选择）、`node_search`（节点搜索）、`workflows`（工作流库）

## 5. 工作区设置、自动下载与默认声音（`workspace.settings.get` / `workspace.settings.update`）

当用户询问或要求修改应用设置（例如「生成的视频能不能自动下载」「帮我把视频声音默认打开」「切到浅色模式」「关掉完成提示音」「画布滚轮改成缩放」「换默认模型」「调大单画布上限」「切直连代理」）时，**优先直接用 `workspace.settings.get` 查看当前设置，并用 `workspace.settings.update` 替用户改好**，改完会自动同步到界面：

- **自动下载生成结果**：
  - 开关：`autoDownloadEnabled: true / false`。开启后，图片、视频、音频生成完成后会自动按项目名建子文件夹保存到本地（即使关闭画布或由助手在后台生成也会自动保存），默认路径是系统下载目录下的 `BeefTV/<项目名>/`。
  - 自定义目录：`autoDownloadDirectory` 传绝对路径（支持 `~` 开头；内置助手/DSH 修改会弹出确认卡经用户确认后生效，已配对读写权限的外部客户端由外部工具自行确认）；传空字符串 `""` 可恢复默认目录。
  - 手动界面入口：左侧栏「存储设置」→「文件与组件」→「自动下载生成结果 / 自动下载目录」；画布顶部项目菜单还支持「下载全部素材」，框选多节点右键可「批量下载素材」。
- **视频默认生成声音**：
  - 配置项：`videoDefaultAudio`（`on` 始终开启 / `off` 始终关闭 / `model` 跟随模型默认与记忆）。设为 `on` 后，新建视频节点、切换视频模型及分镜表批量建视频节点都会为支持声音的模型默认开启「生成声音」，且单个视频节点底部参数条上可直接看到「有声 / 静音」并一键切换。
  - 手动界面入口：左下角头像 → 设置 → 通用设置 →「视频默认生成声音」。
- **其他可直接代改的设置**：
  - 外观主题：`theme`（`dark` / `light` / `system`）
  - 任务完成提示音：`taskCompletionSound`（`true` / `false`，画布生成与内置助手完成都会触发）、提示音样式 `taskCompletionSoundPreset`（`chime` 清脆双音 / `glass` 水晶铃声 / `marimba` 木琴三连 / `chord` 暖调和弦 / `bubble` 水滴气泡 / `bell` 风铃轻响）与本地音量 `taskCompletionSoundVolume`（`0–100`，默认 `80`，`0` 为静音）
  - 画布交互：`canvasMinimap`（小地图）、`canvasSnapToGrid`（网格吸附）、`canvasShowConnections`（显示连线）、`canvasWheelBehavior`（`auto` / `zoom` / `pan`）、`canvasAgentFollow`（镜头自动跟随）、`canvasMediaPerformance`（`auto` / `quality` / `performance`）
  - 反推提示词：`imageReversePrompt`、`videoReversePrompt`（传 `""` 恢复默认）
  - 单画布容量上限：`canvasDocumentLimitMB`（`0` 表示不限制，`0–512`）
  - 默认模型：`defaultModels`（`textModel` / `imageModel` / `videoModel` / `audioModel` / `assistantModel` / `mediaReviewModel`）
  - 网络代理：`networkProxyMode`（`system` 跟随系统 / `direct` 直连；内置助手/DSH 修改会弹出确认卡，已配对读写权限的外部客户端由外部工具自行确认）
  - 本地 Whisper 字幕服务：`localWhisperBaseUrl`（填本机或局域网 whisper.cpp 地址，例如 `http://127.0.0.1:8178`，供「自动识别字幕」免费本地转写使用；传 `""` 清除；内置助手/DSH 修改会弹出确认卡；手动入口：设置 → 通用设置 →「本地 Whisper 字幕服务」）
  - 以上设置同样向已配对读写权限的外部 Agent（如 Codex / Claude Code）开放读取与修改。
- **需要系统弹窗或手动确认的设置**（如工作区数据目录迁移、用系统选框挑文件夹、安装深度捕捉组件）：在画布上调用 `canvas.ui.control(action="open_settings", settingsSection="storage")`（还支持 `general` / `channels` / `prompts` / `diagnostics`）直接帮用户打开对应设置页。

## 6. 常见排查与权限说明

- **生成失败怎么查**：先看制作现场摘要和节点的真实错误摘要（或 `task.get`），原样告知真实失败原因；可取回结果的任务提示用户优先恢复原结果，不重复扣费提交。
- **价格与模型支持**：一律先查 `model.catalog` 和 `generation.estimate`，不凭印象猜分辨率、时长或报价。
- **助手权限三档**（输入框左下角切换）：
  - **只读**：仅查看和分析画布，不能修改。
  - **画布（默认）**：可修改当前画布、配置参数、跑免费本地处理，并在用户确认方案卡片（或预算包额度内）后发起付费生成。
  - **全部**：额外允许新建其他画布及调用底层工作区接口。
- **不编造不存在的功能**：如果界面上没有该入口或工具暂不支持某项自动修改（例如批量创作表的逐行编辑、手绘涂抹），如实说明，并尽量用 `canvas.ui.control` 帮用户直接打开对应位置。
