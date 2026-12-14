# 上游更新与验证记录

2026-12-14 同步 `05ff3194` 到 `b96f4eeb` 的 64 个主线提交，涵盖 v2.10.0 及之后 11 个提交。包括素材库分类统计、翻页和 Windows 深度组件安装遇到文件占用时的重试与清理。qisiTV 网页与本机引擎版本均为 `v2.10.0-web-beta.1`。继续采用本机项目、独立模型服务与显式连接引擎。上游账号空间、云同步和会员收款、本机程序静默更新及关闭后常驻不进入此次网页交付。保留来源许可及原作者署名。

项目树以画布分组呈现。媒体工具包括自动拆镜、字幕校正和可声明的协议扩展，实际可用性取决于引擎及模型服务配置。qisi API 与 LikeAI 的密钥、历史任务和收费确认各自独立。

2026-12-08 从上次基线 `cf68afc6` 同步至 `05ff3194`，共 112 个上游主线提交，包含 v2.8.5 发布后 22 个提交。对应 qisiTV 网页与引擎版本为 `v2.8.5-web-beta.1`。

2026-11-30 从 `fedc864f` 同步至 `cf68afc6`，共 24 个上游提交，包括 v2.6.1、v2.6.2 和其后四个主分支提交。本次网页与引擎版本为 `v2.6.2-web-beta.1`。基础编辑仍可直接在浏览器使用，已配对的本机引擎提供按需发现的 Agent 能力与创作技能。

2026-11-28 合入上游主分支 `fedc864f`（v2.6.0 版本提交），相对上次基线 `7205e22b` 共 124 个提交。qisiTV 网页和本机引擎版本为 `v2.6.0-web-beta.1`。

2026-11-18 同步上游主分支 `7205e22b4ed4250e7e4da0032f096ad2086ae198`（v2.2.5 后的 26 个提交）。上游尚未发布新正式版，qisiTV 版本为 `v2.2.5-web-beta.2`。同步包括图片历史、智能擦除、失败诊断、按需加载及插件市场迁移；保留 qisiTV 的网页直接使用、本机目录、双服务配置与 MCP 配对边界。上游拆分的保存、样式、导演台模块已重新接入网页适配，许可证与历史作者归属随分发保留。

此次适配修复助手作用域恢复时自动打开引擎提示、启动故障缺少返回网页入口、社区插件冷缓存预览遗漏引擎鉴权，以及导演台和灯光资源的子路径问题。社区插件改为按需安装，图片／视频生成是否支持新增处理操作仍以用户所配置服务的能力目录为准。浏览器回归覆盖独立存储、失效授权、素材原文件下载与失败后取回；所有生成验证使用本地模拟服务，不代表已完成供应商收费模型实测。

跨平台检查发现 Windows 新命名管道直接返回的文件错误不满足 `net.Error`，HTTP 服务中断后台读取时会误取消整条连接，使后续 Agent 操作误报目录冲突。现将非 EOF 错误包装为保留原始原因的 `net.OpError`，并在 Windows 检查中加入真实管道的超时恢复、连续请求连接复用回归。

当前维护目标为 **上游功能完整对齐、以 Web 交付**，见[网页完整功能对齐设计](design/web-feature-parity.md)。`v2.0.3-web-beta.2` 已于 2026-10-24 发布到 cheeser.link，采用网页与独立本机引擎。2026-11-02 同步分支升级至 `v2.1.2-web-beta.1`；代码同步与网站发布分别记录，不能用源码版本代替线上版本。此前“不增加网页内 Agent”“暂缓工作流、技能市场”等是历史边界，不再作为排除功能的依据。

2026-11-17 从 v2.2.1 合入 [BeefTV v2.2.5](https://github.com/glanderness/BeefTV/releases/tag/v2.2.5)（`c52a2c43`，136 个提交），qisiTV 网页与可选引擎版本为 `v2.2.5-web-beta.1`。保留浏览器本地项目、两个模型服务预设及不重复提交的取回流程；收费能力以已配置服务商实际支持为准。保留 Infinite Canvas 与影策 Open AI Canvas 的来源和版权说明。

2026-11-12 从上一基线 `9c901178` 合并 [BeefTV 正式版 v2.2.1](https://github.com/glanderness/BeefTV/releases/tag/v2.2.1)（`c01e37b2`），共 198 个上游提交。qisiTV 网页与可选引擎的源码版本均为 `v2.2.1-web-beta.1`。基础画布直接在浏览器打开；需要本机服务的功能通过配对后的引擎运行。插件市场的 npm 包标识沿用原始发布者命名。该版本未改变上游 LICENSE、NOTICE 或 licenses 下的许可文本。上次同步见 [2026-11-02 同步记录](upstream-sync-20261102.md)。此前为 [2026-10-24 同步记录](upstream-sync-20261024.md)、[v1.5.16 同步记录](upstream-sync-20261022.md)、[v1.5.12 同步记录](upstream-sync-20261014.md) 和 [v1.5.11 同步记录](upstream-sync-20261010.md)。以下保留 v1.5.10 的历史范围与验收，不描述当前引擎模式。

上游于 `6b30abfe` 为其后新增原创内容引入源码可用许可，其中对外提供免费或收费网站服务需单独书面授权；历史 MIT 内容仍维持原许可。未来同步必须核对具体补丁首次发布时的许可证、来源和授权范围，不以文件仍包含旧代码为由将新增部分视为 MIT。qisiTV 自有修复和已确认 MIT 的历史补丁可继续维护。

qisiTV **v1.5.10** 基于上游 v1.5.9（`e2fd1d3`）和已有 qisiTV 定制，选择性吸收后续修复。它不是上游 v1.6.23 的完整合并，版本号也不表示已具备该版本的全部功能。

## 本次吸收范围

| 上游提交 | 改动 | qisiTV 适配 |
| --- | --- | --- |
| [`5da4253`](https://github.com/glanderness/BeefTV/commit/5da4253) | 复制媒体后节点丢失 | 副本移除原生成提交标记，避免普通保存把副本当成未确认生成结果过滤。 |
| [`522cd03`](https://github.com/glanderness/BeefTV/commit/522cd03) | 恢复画布备份导入入口 | 使用已有 ZIP 备份格式；新项目与媒体独立编号，目录授权与实际写入成功后才计为完成，失败保留已完成项目并说明剩余数量。 |
| [`85cb345`](https://github.com/glanderness/BeefTV/commit/85cb345) | 项目库操作栏换行 | 工具栏按内容宽度排列，容纳导入按钮并在窄窗口换行。 |
| [`852961a`](https://github.com/glanderness/BeefTV/commit/852961a) | 打开的任务详情持续更新 | 保留浏览器 LikeAI 任务查询与安全日志投影，适配查询取消、终态及画布切换。 |
| [`3a74793`](https://github.com/glanderness/BeefTV/commit/3a74793) | 取回原任务结果 | 按 LikeAI 浏览器任务链改写，校验当前画布与节点；复用已受理任务，不重新提交付费生成。 |

导入会拒绝缺失媒体或无法恢复的临时链接，并清除原任务、素材绑定和生成提交标记；不会用原项目缓存补出一个看似成功的新项目。绘图文档按新项目 ID 隔离保存。

## 保持的产品边界

- 浏览器是项目文件的唯一写入者，每个项目和素材保存在使用者授权的本机文件夹；IndexedDB 仍是缓存，不替代目录持久化。
- 保留外部本机 MCP 客户端与网页配对流程，不增加网页内 Agent、账号或云端工作区。
- 保留 qisiTV 品牌与 LikeAI 服务适配，不恢复上游钱包或其他服务商入口。
- 上游 pi Agent、整套后端 MCP 重构和导演台大改暂缓。后续迁移需要单独核对依赖、数据格式及回归修复。

同次整合保留独立开发的 qisi API 接入（`631e79f`）：使用独立 Key，保留官方 LikeAI 的既有配置。中转站的账号、计费和托管部署属于该服务的交付范围；画布项目仍由本机目录保存。

## 验证记录

联合 qisi API 代码后，实际通过 **75 项专项测试**、**10 项任务详情浏览器测试**、**1 项恢复反馈浏览器测试**、TypeScript 检查、生产构建和 diff 空白检查。核心复验命令：

```sh
cd web
bun test test/canvas-node-copy.test.ts test/generation-storage-consistency.test.ts test/canvas-backup-import.test.ts test/browser-project-folder.test.ts test/local-canvas-import-copy.test.ts test/browser-likeai-tasks.test.ts test/browser-qisi-api.test.ts test/canvas-generation-task-sync.test.ts test/canvas-resource-reload.test.ts test/canvas-resource-reload-persistence.test.ts test/canvas-generation-backend-commit.test.ts
bun test test/task-details.browser.test.ts
bun test test/canvas-resource-reload-feedback.browser.test.ts
bun run typecheck
VITE_QISITV_BROWSER_ONLY=1 QISITV_WEB_BASE=/qisitv/ bun run build
git diff --check
```

覆盖目录权限中断、磁盘写入失败、部分成功、重复导入隔离、嵌套媒体引用、缺失文件，以及原任务素材不能被副本重新绑定。真实 consumer、IndexedDB 与编辑器 adapter 的回归覆盖保存期间继续编辑、目录确认推进版本号、失败后再次附加原结果。任务详情测试使用独立无头浏览器验证刷新、关闭取消、终态和迟到响应。

全局通知沿用隐藏策略。导入与取回原结果的反馈改为页面内状态，恢复反馈测试验证全局通知隐藏时的进度、成功、失败、外部 Agent 指引和关闭操作。

最终构建已做页面验收：项目列表明暗主题、720px 窗口工具栏换行、导入按钮选取测试备份、未授权目录时的可见错误和设置跳转，以及 WorkBuddy 顺序与 LikeAI / qisi API 双配置入口。

目录测试使用内存文件系统模拟，持久化回归模拟目录写入确认。原生目录选择器的实机授权未完成自动验收，不能把这些测试称为跨浏览器磁盘验收。任务响应使用 mock，不提交真实付费生成；可查询原任务不代表获准创建新收费任务。

ZIP 导入仍沿用原有同步解压实现，大体积备份的解压可能阻塞页面；本次未改造归档引擎。
