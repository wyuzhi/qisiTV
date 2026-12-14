# BeefTV 声明式协议插件规范速查（`beeftv.plugin/v3`）

编写或修复任意 `custom-*` 协议插件前先核对本手册，再结合 `templates/*.json` 与 `plugin.protocol.inspect`（查看官方内置范本）出稿。

## 1. 标识与结构要求

- `apiVersion`：推荐 `"beeftv.plugin/v3"`（同时兼容 `"beeftv.plugin/v2"`）。
- `id` 与 `contributes.providers[].id`：必须以 `custom-` 开头，仅允许小写字母、数字和连字符（正则 `^custom-[a-z0-9][a-z0-9-]{1,60}$`）。
- `permissions`：填 `["generation.run"]`。
- `configuration.fields`：至少声明密钥字段 `{ "name": "apiKey", "type": "secret", "label": "API Key", "required": true }`。
- `scopes`：推荐 `["user.custom-channel", "canvas", "creation", "agent"]`。
- `capabilities`：按实际能力填写 `["text"]`、`["image"]`、`["video"]`、`["audio"]` 之一或多个。

## 2. URL 拼接规则（极易踩坑）

- **默认模式（`originPath` 为 `false` 或省略）**：
  - 若渠道 `baseUrl` 不含路径（如 `https://api.vendor.com`），BeefTV 会自动补 `/v1`，再拼 `path`（变成 `https://api.vendor.com/v1<path>`）。
  - 若渠道 `baseUrl` 已含路径前缀（如 `https://relay.vendor.com/api/external/v1`），则直接拼接 `path`（如 `path: "/image/task/create"` -> `.../api/external/v1/image/task/create`）。
- **站点根路径模式（`"originPath": true`）**：
  - 忽略 `baseUrl` 的路径部分，直接以 `scheme://host` + `path` 请求（适合接口路径不以 `/v1` 开头或各接口前缀不一致的服务）。
- **验证方法**：一律在 `plugin.protocol.try` 里传实际 `baseUrl`，核对返回的 `url` 和 `pollPreview.url` 与文档逐字符一致。

## 3. 鉴权写法（`auth`）

- Bearer Token（最常见）：`{ "type": "bearer", "field": "apiKey" }`
- 自定义 Header：`{ "type": "header", "header": "X-API-Key", "field": "apiKey", "prefix": "" }`
- Query 参数：`{ "type": "query", "query": "key", "field": "apiKey" }`

## 4. 请求构造可用变量（`create` / `poll` / `cancel`）

在 `body`、`headers`、`query`、`variables` 中通过 `{ "$ref": "<path>" }` 或 `"${<path>}"` 取值：

| 变量路径 | 说明 |
| --- | --- |
| `request.model` | 模型 ID（已去掉渠道前缀） |
| `request.prompt` | 提示词文本 |
| `request.instructions` | 系统提示词（文本/对话能力） |
| `request.messages` | 标准 OpenAI `[{role, content}]` 消息数组 |
| `request.aspectRatio` / `request.output.aspectRatio` | 画面比例，如 `"16:9"`、`"1:1"` |
| `request.resolution` / `request.output.resolution` | 分辨率/清晰度，如 `"1K"`、`"2K"`、`"720p"`、`"1080p"` |
| `request.quality` / `request.output.quality` | 画质档位 |
| `request.duration` / `request.output.duration` | 视频时长（整数秒） |
| `request.imageCount` / `request.output.count` | 生图张数 |
| `request.generateAudio` / `request.output.generateAudio` | 是否生成声音（布尔） |
| `request.images` / `request.videos` / `request.audios` | 参考媒体数组，每项含 `url`、`dataUrl`、`role`、`mimeType` |
| `request.providerOptions.<providerId>.<key>` | 自定义参数面板传入的选项 |
| `vars.<name>` | `provider.variables` 里先求值的局部变量 |
| `taskId` | **仅 `poll` / `cancel` / `result` 可用**：`create` 返回的上游任务 ID |

### `poll` 传 `taskId` 铁律

- **`{{taskId}}` 仅在 `path` 字符串中生效**（如 `"path": "/tasks/{{taskId}}"`）。
- **在 `poll.body`（POST JSON）或 `poll.query`（GET 查询参数）中绝不能写 `"{{taskId}}"`，必须写 `{ "$ref": "taskId" }`！**
- 不要写成 `request.taskId` 或 `request.task_id`（求值为 `nil`，对象字段会被剥离成 `{}`）。

## 5. 响应解析两套写法（严禁混用前缀）

BeefTV 对每条 JSON 响应同时支持两套解析字段，**环境前缀不同**：

1. **表达式字段（支持全部 `$` 运算符，`$ref` 必须以 `response.` 开头）**：
   - `taskId`：如 `{ "$coalesce": [{ "$ref": "response.data.task_id" }, { "$ref": "response.task_id" }, { "$ref": "taskId" }] }`
   - `status`：如 `{ "$ref": "response.data.status" }`（或用 `$switch` 映射）
   - `message`：如 `{ "$coalesce": [{ "$ref": "response.message" }, { "$ref": "response.msg" }, { "$ref": "response.error.message" }] }`
   - `images` / `videos` / `audios`：可直接指向单个 URL 字符串、URL 字符串数组、或含 `url`/`image_url`/`video_url`/`audio_url`/`b64_json`/`dataUrl` 的对象数组。
   - `text` / `reasoning`：文本/推理输出字符串。
2. **路径数组字段（纯点分路径，支持 `*` 通配，严禁带 `response.` 前缀）**：
   - `taskIdPaths`：如 `["data.task_id", "task_id"]`
   - `statusPaths`：如 `["data.status", "status"]`
   - `messagePaths`：如 `["message", "msg", "error.message"]`
   - `resultUrlPaths` / `resultPaths`：如 `["data.images.*.url", "data.url"]`（必须同时声明 `"resultKind": "image"` / `"video"` / `"audio"`）
   - `errorPaths`：如 `["code", "error.code", "error.message"]`
   - `successCodes`：配合 `errorPaths` 使用，列出表示成功的业务码（如 `[0, 200]` 或 `[1]` 或 `[10000]`）；未命中 `successCodes` 的非零/非空值会判定为 `failed`。
3. **临时链接标记**：上游产物 URL 有过期时间时加 `"resultEphemeral": true`，BeefTV 会立即下载落盘到本地素材库。

## 6. 状态白名单与 `$switch` 映射

BeefTV 内置 `normalizeStatus` 仅识别以下英文状态（不区分大小写）：
- **排队中（`pending`）**：`queued`、`pending`、`created`、`submitted`、`in_queue`、`task_status_queued`、`preparing`、`queueing`
- **进行中（`processing`）**：`running`、`processing`、`in_progress`、`executing`、`task_status_running`
- **成功（`succeeded`）**：`succeeded`、`success`、`completed`、`complete`、`done`、`task_status_succeed`、`finish`、`finished`
- **失败（`failed`）**：`failed`、`fail`、`failure`、`error`、`expired`、`task_status_fail`、`unknown`、`suspended`
- **已取消（`cancelled`）**：`cancelled`、`canceled`、`aborted`

若第三方使用数字状态（如 `0/1/2/3`）或自定义状态词（如 `"SUCCESSFUL"`、`"IN_QUEUE"` 以外的词），必须用 `$switch` 显式映射：

```json
"status": {
  "$switch": {
    "cases": [
      { "when": { "$in": [{ "$ref": "response.data.state" }, [0, "WAIT", "QUEUED"]] }, "then": "pending" },
      { "when": { "$in": [{ "$ref": "response.data.state" }, [1, "GENERATING"]] }, "then": "processing" },
      { "when": { "$in": [{ "$ref": "response.data.state" }, [2, "SUCCESSFUL"]] }, "then": "succeeded" },
      { "when": { "$in": [{ "$ref": "response.data.state" }, [3, "FAILED", "ERROR"]] }, "then": "failed" }
    ],
    "default": { "$ref": "response.data.state" }
  }
}
```

## 7. 常用表达式运算符速查

- `{ "$ref": "path.to.field" }`：按点分路径取值（数组可用数字下标如 `response.data.0.url`）
- `{ "$coalesce": [expr1, expr2, ...] }`：返回第一个非空值（常用于多字段兜底和默认值）
- `{ "$omitEmpty": expr }`：空字符串/空数组/空对象转 `nil`（从请求 JSON 中自动省略该键）
- `{ "$if": { "condition": cond, "then": a, "else": b } }`：条件分支
- `{ "$switch": { "cases": [{ "when": cond, "then": val }], "default": fallback } }`：多分支映射
- `{ "$map": { "from": arrExpr, "as": "item", "in": outExpr } }` / `$flatMap` / `$filter`：数组转换
- `{ "$concat": [a, b, ...] }` / `{ "$concatArrays": [arr1, arr2] }`：拼接字符串或数组
- `{ "$eq": [a, b] }` / `{ "$ne": [a, b] }` / `{ "$in": [val, arr] }` / `{ "$and": [...] }` / `{ "$or": [...] }` / `{ "$not": expr }`：逻辑比较
- `{ "$lower": expr }` / `{ "$upper": expr }` / `{ "$trim": expr }` / `{ "$toString": expr }` / `{ "$toInt": expr }` / `{ "$toBool": expr }`：类型与字符串转换
- `{ "$literal": value }`：输出字面值

## 8. 参数声明（`parameters`）避免默认非法值

如果上游对清晰度/比例/时长有严格枚举（例如只接受 `1K / 2K / 4K`，不接受 `720`），应在 provider 中声明 `parameters` 并在 `body` 中通过 `$coalesce` 或 `$switch` 兜底合法默认值，避免画布传出上游不支持的档位导致 `HTTP 400`。

## 9. 安装前必查清单（4 项全绿再 `install`）

1. `plugin.protocol.validate` 返回 `ok: true`。
2. `plugin.protocol.try` 传入测试参数与文档里的 `sampleCreateResponse`、`samplePollResponse`：
   - `url` 与 `pollPreview.url` 和文档完全一致；
   - `pollPreview` 的 URL / query / body 中确实带有 `taskId`；
   - `parsedCreate.taskId` 非空（异步协议）；
   - `parsedPoll.status == "succeeded"` 且 `imageCount` / `videoCount` / `audioCount` `> 0`；
   - `warnings` 为空。
3. 若修改既有插件，递增 `version`，安装前/实测前先 `task.cancel` 取消画布上残留的旧任务。
4. 绝不在插件 manifest 或回复中硬编码或回显明文 API Key。
