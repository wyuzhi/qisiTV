---
name: beeftv-ecosystem
description: 在 BeefTV 中接入第三方模型 API、编写并排错自定义声明式协议插件、配置联网搜索与管理插件/技能生态。当用户提供 API Key 与第三方接口文档（文本、文件或 URL）、需要适配全新私有异步/同步协议、修复已装自定义协议插件轮询或解析失败、或安装社区插件与技能时使用。不适合普通画布创作出图写提示词（走 beeftv-canvas 或模型提示词技能）、画布界面与快捷键答疑（走 beeftv-canvas-guide）、审片与剪辑交付（走 beeftv-media-review / beeftv-timeline-deliver）或修改 BeefTV 宿主源码。
metadata:
  short-description: 第三方 API 接入、协议插件编写与生态配置
  sunny_skill_type: contract
---

# BeefTV 开放生态与第三方 API 接入工作法

这份技能指导内置创作助手与外部 MCP Agent 安全、准确地完成第三方模型接入、声明式协议插件编写与排错、联网搜索配置及插件/技能管理。

## 适用边界与不适用场景

- **适用**：配置第三方 API 渠道、把任意私有 HTTP API 封装成 `custom-*` 声明式协议插件、修复自定义协议轮询/解析问题、配置联网搜索、安装/起草技能与插件。
- **不适用（跳过本技能）**：只做普通画布创作或写模型提示词、回答界面操作问题、剪辑审片，或要求修改 BeefTV 本身客户端代码。

## 1. 接入第三方 API 的标准顺序（绝不盲猜）

1. **读完原始文档**：
   - 用户直接贴了文档：提炼 Base URL、鉴权方式、各能力接口路径、请求参数、异步轮询方式，以及**进行中 / 完成态 / 失败态的真实 JSON 返回示例**。
   - 用户附带文件：用 `file.read` 分页读完；给了网址：用 `web.fetch` 读取（超长按 `nextOffset` 翻页）；需查公开文档：用 `web.search`。
   - **缺关键信息就先问**：若文档缺失轮询接口或完成态返回 JSON 字段，先请用户补充，不凭猜测编造字段名。
2. **先查内置 50+ 协议，能复用就不造新插件**：
   - 调 `workspace.channel.list` 查看已有渠道与内置协议（OpenAI 兼容、Anthropic、Gemini、火山、腾讯、Kling、Fal、MiniMax、xAI 等）。
   - 若已兼容：先调 `workspace.channel.probe` 校验地址与模型列表，再调 `workspace.channel.upsert` 增量写入（自动保留其他渠道与未改动密钥，用户点击确认卡后生效）。
3. **全新私有协议：按「读规范 -> 写清单 -> 全链路离线试跑 -> 安装」四步闭环**：
   - **第一步：先读规范与范本**：用 `skill.file` 读取本技能的 `references/protocol-manifest-guide.md` 与对应模板（`templates/sync-image.json`、`templates/async-post-poll.json` 或 `templates/async-get-poll.json`）。如需参考复杂官方写法，调 `plugin.protocol.inspect` 查看内置协议完整清单（例如 `kling-image`、`volcengine-jimeng-image`、`dashscope-qwen-image`、`google-gemini-veo`），**禁止**猜测 `/files/manifest.json` 路径。
   - **第二步：编写 `beeftv.plugin/v3` 清单**：
     - 插件 ID 与每个 `providers[].id` 必须以 `custom-` 开头（仅小写字母、数字和连字符）。
     - 严守核心语法红线（细则见 `references/protocol-manifest-guide.md`）：
       1. `{{taskId}}` 仅在 `path` 字符串生效；在 `poll.body` 或 `poll.query` 中传任务 ID 必须写 `{"$ref": "taskId"}`。
       2. `response` 表达式字段（`taskId`/`status`/`images`/`videos`/`audios`/`message`）里的 `$ref` 必须以 **`response.`** 开头；路径数组字段（`taskIdPaths`/`statusPaths`/`resultUrlPaths`/`errorPaths`/`messagePaths`）**不能带 `response.` 前缀**。
       3. 非标准状态词（不在内置白名单）必须用 `$switch` 映射为 `pending` / `processing` / `succeeded` / `failed`。
       4. 若上游在 `HTTP 200` 中用 `code`/`error` 报业务错，必须声明 `errorPaths` 与 `successCodes`（如 `[0, 200]` 或 `[1]`）。
       5. 若 `baseUrl` 不含 `/v1` 而文档路径自带完整前缀（如 `/api/external/v1/...`），按需设 `"originPath": true` 或把公共前缀放进 `baseUrl`，避免自动拼出多余 `/v1`。
   - **第三步：离线校验 + 带样例全链路试跑（必须清零告警）**：
     - 调 `plugin.protocol.validate` 校验语法与字段合法性。
     - 调 `plugin.protocol.try`，传入测试 `model`、`prompt`、`baseUrl`、参数（`resolution`/`aspectRatio`/`duration` 等），以及文档里的 **`sampleCreateResponse`** 与完成态 **`samplePollResponse`**。
     - 逐项核对 `url`、`body`、`pollPreview`（确认 `taskId` 确实落进请求）、`parsedCreate.taskId`、`parsedPoll.status == "succeeded"`、产出媒体数量 `> 0`，且 **`warnings` 为空**；若有告警或解析为空，先改清再安装。
   - **第四步：热安装并配好渠道**：
     - 调 `plugin.protocol.install`（用户确认后立即热加载，升级保留）。
     - 调 `workspace.channel.upsert` 写入渠道和 `modelProfiles`（显式指定 `protocol: "custom-..."` 与 `capability`）。
     - 若第三方图生视频/参考生图接口要求公网 URL 而拒绝 data URL，提醒用户并可用 `canvas.ui.control(action="open_settings", settingsSection="storage")` 打开统一设置中心「存储与缓存 → 高级选项 → 参考素材对象存储」配置 S3 / 腾讯云 COS / Cloudflare R2。

## 2. 排错已安装的自定义协议（看线索、不盲改）

1. 调 `task.get` 读取失败任务的 `error` 与 `failureDiagnostics`（含脱敏后的上游报错与 `响应字段：...` 结构骨架）。
2. 调 `plugin.protocol.inspect` 回读已装 `custom-*` 插件的完整清单。
3. 对照真实响应字段修正 `poll` / `response`，**版本号递增**（如 `1.0.2 -> 1.0.3`），带真实样例重跑 `plugin.protocol.try` 确认通过后再 `plugin.protocol.install`。
4. **旧任务不热加载新插件**：若画布上还有旧的卡住任务，先调 `task.cancel` 取消旧任务，再发起新的测试提案让用户确认执行。

## 3. 联网搜索与社区生态

- **联网搜索**：查资料用 `web.search` / `web.fetch`；配置搜索 Key 用 `workspace.web_search.configure`（可选 `test: true`）。
- **社区插件与技能**：找插件用 `plugin.catalog` / `plugin.market.search` + `plugin.install`；找技能用 `skill.market.search` / `skill.market.get` + `skill.market.install` 或 `skill.github.install`；写私人技能用 `skill.draft`（支持 `files` 附带 `references/*` / `templates/*`），投稿走 `skill.publish.prepare`。

## 输出契约（Output Contract）

每次完成第三方接入或协议插件修复后，向用户交付：
- **安全红线**：回复、总结与清单中绝不回显用户提供的明文 API Key / Token。
- **配置与验证结果**：说明复用的内置协议或安装的 `custom-*` 插件 ID/版本、绑定的模型列表，以及 `plugin.protocol.try` 对 `create`、`pollPreview`、`parsedCreate`、`parsedPoll` 的实测验证结论（若未测或有未解告警必须明说）。
- **下一步动作**：提示用户在确认卡点击「确认执行」，以及实测前是否需取消旧任务。

## 随包参考与模板（按需用 `skill.file` 读取）

- `references/protocol-manifest-guide.md`：声明式协议完整字段、变量、表达式运算符、状态白名单与避坑速查。
- `templates/sync-image.json`：同步生图最小标准模板。
- `templates/async-post-poll.json`：异步 `POST` 轮询标准模板（含 `originPath`、`$ref: taskId`、`$switch`、`errorPaths`/`successCodes`）。
- `templates/async-get-poll.json`：异步 `GET` 轮询标准模板（路径占位与 Query 两种传参）。
