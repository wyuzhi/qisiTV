---
name: beeftv-computer-use
description: 当需要通过开源 Cua Driver（mcp__cua_driver__*）后台查看或操作没有官方接口/MCP 的本机桌面软件（如剪映、After Effects、Premiere、Photoshop、Keynote、外部网页审核后台等），或查看正在运行的外部创作软件窗口画面并安全协同交付时使用。
---

# 电脑软件后台协同（Cua Driver）

通过本机可选安装的 MIT 开源 `cua-driver` MCP，在不抢用户鼠标与前台窗口的前提下，观察并操控没有原生接口的桌面创作软件，与 BeefTV 画布素材和本地工具协同工作。

## 1. 接口优先，GUI 操控只做兜底

1. **先走原生接口与本地能力**：
   - 画布编辑、本地 FFmpeg 剪辑/静音检测/合规角标/Whisper 转写、本地文件夹与 NAS 只读挂载一律先用 BeefTV 原生工具；
   - 飞书审片、Blender 场景桥接、DaVinci Resolve 脚本接口等已配专用 MCP 的软件，优先用专用 MCP（更稳、更快、Token 成本更低）。
2. **何时启用 Cua Driver**：
   - 目标软件没有开放本地 API/MCP（例如剪映、After Effects、Premiere、Photoshop、Keynote、浏览器后台页面等）；
   - 或需要先看一眼用户电脑上已打开的专业软件窗口（如检查工程状态、轨道布局、导出弹窗或未保存提示）再做决定。
3. 先调用 `tool_search` 检查当前会话是否已连接 `mcp__cua_driver__*`。若未连接，引导用户前往「连接 Agent → 内置助手外部 MCP → 添加 MCP」选择 **「本机软件操控（Cua Driver）」** 一键预设，按提示安装 `cua-driver` 并完成测试连接。

## 2. 低成本精准观察（省 Token、免打扰）

1. **直接查软件与窗口，无需多余会话初始化**：只读观察时直接调用 `list_apps` / `list_windows` 锁定目标软件的精确 `pid` 与 `window_id`，不需要先调 `start_session`。
2. **有界读取，避免整树刷屏**：
   - 调用 `get_window_state` 时优先传 `query`（按按钮/控件关键词过滤）或限定 `max_elements`；
   - 若只需要看软件画面而不需要读控件树，传 `include_accessibility_tree: false`；
   - 动作完成后优先用 `verify_state` 或带 `since: "latest"` 的增量读取核对结果，不反复抓全屏大图。
3. **只读白名单免打扰**：查看软件列表、窗口列表、定向窗口画面（`get_window_state`）、无打扰权限健康检查（`health_report`）与状态复核默认自动放行；避免默认调用全屏截图（`get_desktop_state`）或会弹系统框的 `check_permissions`。

## 3. 后台非侵入操作 + 批量合并

1. **保护用户前台焦点**：
   - 优先使用快照返回的精确 `element_token`（格式 `<snapshot_id>:N`）配合 `delivery_mode: "background"` 执行点击、设值、输入或菜单调用（`invoke_menu`），不擅自调用 `bring_to_front` 抢占用户前台窗口；
   - 仅当画布/3D 视口等控件树无法触达时，才基于同一份新鲜窗口截图使用像素坐标。
2. **把连续已知动作打包为一次 `run_steps`**：
   - 多个连续已知步骤（如填表、选下拉、点确认）尽量合并为单次 `run_steps({ steps: [...], observe: {} })`，遇错即停并同包返回状态变化，既减少确认打扰又显著降低模型轮次与 Token 费用。

## 4. 严守外部确认卡与安全红线

1. **写操作必过确认卡**：启动/关闭软件、点击、输入、快捷键、菜单执行、调整窗口、剪贴板读写与浏览器操作都会弹出 BeefTV **「待批准 · 外部工具调用」** 确认卡。发起前先用一句大白话向用户说明**目标软件、具体动作与预期结果**，等待用户点击「确认执行」。
2. **被拒绝立即停止**：若用户拒绝某步操作，立刻停手并给出清晰的手动替代步骤，不换工具绕过确认重试。
3. **绝对红线**：未经用户当轮明确授权，严禁执行支付/下单、修改账号密码或安全设置、公开发布内容、删除原始素材或工程文件、或接管用户已登录的个人浏览器配置。
