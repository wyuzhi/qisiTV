---
name: beeftv-ecosystem
description: 当用户要求在 BeefTV 中配置第三方 API（直接提供 API Key 与接口文档/文档链接）、编写并安装自定义声明式协议插件、配置联网搜索、安装社区插件或市场/GitHub 技能，或创建/更新带辅助文件的私人技能时使用。内置助手与外部 MCP 均适用。
---

# BeefTV 开放生态与第三方接入工作法

这份技能指导内置创作助手与外部 MCP Agent 安全、准确地完成第三方模型接入、协议插件编写、联网搜索配置以及插件/技能生态管理。所有配置与用户安装的插件/技能均保存在工作区独立数据目录中，客户端升级和存储目录迁移后自动保留。

## 1. 用户丢 API Key + 第三方文档：一键配好模型渠道

按以下顺序执行，不凭猜测填地址或模型名：

1. **读完整文档**：
   - 用户直接粘贴了文档：提取 Base URL、鉴权方式、接口路径、模型 ID 与支持能力（`text` / `image` / `video` / `audio`）。
   - 用户附带了 PDF / Word / Markdown / TXT 文件：先用 `file.read` 分页读完。
   - 用户提供了文档网址（URL）：直接调 `web.fetch` 读取公开文档（无需额外搜索 Key，超长文档按 `nextOffset` 翻页）；需要查找最新官方文档时用 `web.search`。
2. **先查现有渠道与内置 50+ 协议**：
   - 调 `workspace.channel.list` 查看已有渠道和全部可用协议（OpenAI 兼容、Anthropic、Gemini、火山、腾讯、Kling、Fal、MiniMax、xAI 等）。
   - 若第三方兼容现有协议：
     - 调 `workspace.channel.probe` 校验请求地址并尝试拉取上游 `/models` 列表（不写入磁盘，不回显密钥）。
     - 调 `workspace.channel.upsert` 增量新增或更新该渠道（自动保留其他渠道与未改动密钥；按需通过 `setAsDefault` 设为默认文本/生图/生视频/音频模型）。
   - **重要安全原则**：回复和总结中绝不复述用户提供的明文 API Key。内置助手调用 `workspace.channel.upsert` 时会自动弹出本地确认卡片，等用户点击「确认执行」后立即生效。

## 2. 第三方是全新私有协议：现场编写声明式协议插件并热加载

当现有 50+ 协议无法匹配第三方文档时，按三步离线验证后再安装：

1. **编写 `beeftv.plugin/v2` 清单**：
   - 插件 ID 与 provider ID 必须使用 `custom-` 前缀（仅小写字母、数字和连字符，例如 `custom-acme-video`），确保永远不与未来官方内置插件冲突。
   - 最小合法同步生图模板：
     ```json
     {
       "apiVersion": "beeftv.plugin/v2",
       "id": "custom-vendor-image",
       "name": "Vendor Image API",
       "version": "1.0.0",
       "description": "第三方声明式生图协议插件",
       "permissions": ["generation.run"],
       "configuration": {
         "fields": [
           { "name": "apiKey", "type": "secret", "label": "API Key", "required": true }
         ]
       },
       "contributes": {
         "providers": [
           {
             "id": "custom-vendor-image",
             "label": "Vendor Image",
             "capabilities": ["image"],
             "scopes": ["user.custom-channel", "canvas", "creation", "agent"],
             "baseUrl": "https://api.vendor.example/v1",
             "auth": { "type": "bearer", "field": "apiKey" },
             "create": {
               "method": "POST",
               "path": "/images/generate",
               "body": {
                 "model": { "$ref": "request.model" },
                 "prompt": { "$ref": "request.prompt" }
               }
             },
             "response": {
               "images": { "$ref": "response.data.0.url" }
             }
           }
         ]
       }
     }
     ```
   - 异步轮询任务只需在 provider 中补充 `poll: { "method": "GET", "path": "/tasks/{{taskId}}" }` 以及 `response.taskId`、`response.status`、`response.videos` / `response.images` / `response.audios` 映射表达式（可参考 `plugin.catalog` 查看现有官方协议的写法）。
2. **离线校验与试跑（必须先过）**：
   - 调 `plugin.protocol.validate` 校验清单语法与字段完整性。
   - 调 `plugin.protocol.try` 传入测试 `model`、`prompt`、`baseUrl`、`options`，逐项核对生成的 `method`、`url`、`headers`、`body`、`auth` 是否与第三方文档完全一致（离线执行，不发网络请求也不消耗额度）。
3. **热安装并配好渠道**：
   - 调 `plugin.protocol.install`（用户确认后打包为 `.beeftv-plugin` 装入工作区并立即生效，无需重启，升级保留）。
   - 随后调 `workspace.channel.upsert` 将新渠道与模型（在 `modelProfiles` 中指定 `protocol: "custom-..."`）配置完成。

## 3. 联网搜索配置

- 需要实时查资料时先用 `web.search`；已知公开网页链接时直接用 `web.fetch`。
- 若用户丢来 DeepSeek 官方搜索 Key、Tavily、Exa 或兼容 `/v1/tools/search` 接口配置，调 `workspace.web_search.configure`（可选 `test: true` 保存后立即测通；DeepSeek 官方搜索接口地址留空默认 `https://api.deepseek.com/v1`）。

## 4. 社区插件与技能生态

- **查找并安装插件**：先调 `plugin.catalog` 看已装插件，或 `plugin.market.search` 搜精选社区插件，再调 `plugin.install`（支持市场插件 ID、npm 包名、`github:owner/repo` 或 `.tgz` 地址）。
- **查找并安装技能**：调 `skill.market.search` / `skill.market.get` 后用 `skill.market.install` 安装市场技能；或直接用 `skill.github.install` 从 GitHub 仓库安装。
- **编写或更新私人技能**：调 `skill.draft` 创建新技能（或传 `skillId` 更新已有私人技能），可通过 `files` 附带 `references/*.md`、`scripts/*` 等多文件；如需公开投稿，再走 `skill.publish.prepare` 由用户在桌面界面确认上传。
