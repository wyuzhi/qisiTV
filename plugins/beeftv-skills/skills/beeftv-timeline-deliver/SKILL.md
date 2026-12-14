---
name: beeftv-timeline-deliver
description: 当画布上已有就绪的镜头视频、图片或音频节点，需要编排多轨时间线、添加转场/多行字幕/音量淡变与响度归一、免费本地渲染成片或导出可编辑工程 ZIP 时使用。不适合口播长片自动去气口与 B-Roll 规划（走 talking-head-auto-edit）、单镜头生图生视频或单纯审片排查（走 beeftv-media-review）。
---

# BeefTV 时间线剪辑与一键成片交付

本技能负责把画布上已就绪的镜头与音轨素材，按准确时长编排为节奏干净、音画平衡、带规范字幕的可播放成片，并同步产出可继续二次编辑的工程 ZIP。

## 1. 排轨前的真实时长核对

- **一律以已绑定节点的真实时长为准**：从节点 `metadata.durationMs` 读取每段视频与音频的实际毫秒时长，不要拿分镜表里的估算秒数直接硬填时间线，否则会出现末尾黑屏或提前截断。
- 若需要把旁白或音乐与画面精细对齐，先用 `media.overview` / `media.check` 查看 `silenceIntervals`：用 `sourceStartMs` 和 `durationMs` 裁掉首尾过长空白，同时在句间保留约 150–300ms 自然呼吸气口。
- 需要把某段视频的原生音频抽出来跨镜延展（J-cut / L-cut）或单独降噪替换时，先调用 `canvas.video.separate_audio` 拆出独立音频节点与静音视频节点。

## 2. 时间线 v2 编排规范（毫秒单位）

构造 `timeline` 对象时遵循以下硬约束，确保一次通过校验：

- **必填顶层结构**：`version: 2`、`durationMs`（与主画面总时长一致）、`tracks`、`clips`、`output`（如 `{ width: 1080, height: 1920, fps: 30, burnSubtitles: true, normalizeLoudness: true }`，其中 `normalizeLoudness: true` 会将最终混音均衡到适合抖音/红果等手机端播放的 -15 LUFS / -1.5 dBFS）。
- **杜绝首尾死静帧与缺音效**：面向竖屏短剧发布时，不要用静止图片撑起 2 秒以上片头或片尾（黄金前 3 秒直接进动态画面与钩子）；有雨夜、开关、敲门等场景提示时，给时间线配齐环境/动作音效轨，不要只留干旁白。
- **轨道不重叠规则**：同一时间点上，可见画面片段（`video` / `image`）在跨轨或同轨上均不可重叠；音频片段（`audio`）允许跨轨叠加，用于原声、旁白与背景音乐分层混音。
- **素材必须已绑定**：每个 `video` / `image` / `audio` 片段引用的 `nodeId` 都必须是当前画布上已就绪且已绑定素材的节点。
- **混音与淡变**：
  - 仅有原生视频声时，给首镜加 `fadeInMs: 200`、尾镜加 `fadeOutMs: 400–600`，避免切口爆音。
  - 有旁白 + 背景音乐时，旁白轨 `volume: 1.0`，背景音乐或环境声压低到 `volume: 0.25–0.35`，避免盖过人声。
- **变速与转场**：
  - 视频或音频片段可设 `speed`（`0.25–4.0`，如 `0.5` 慢动作升格、`1.5` 加快节奏）；注意加快倍速时消耗的源素材时长为 `durationMs × speed`，不能超过源素材剩余长度。
  - 画面片段（`video` / `image`）可设入场转场 `transitionIn: { type: "crossfade" | "dip_to_black", durationMs: 300..2000 }`（`crossfade` 叠化需紧邻前序画面片段，不改变全片总时长、不会导致字幕和音轨错位；`dip_to_black` 黑场过渡适合场景切换或片头淡入）。
- **多行字幕写法**：
  - 字幕片段放在 `subtitle` 轨，**优先使用 `lines` 字符串数组**（例如 `lines: ["第一行字幕", "第二行字幕"]`），由工具写入真实换行，不要把字面量 `\n` 塞进单行 `text`。
  - 每行中文字数控制在 14–18 字内、英文字数适中，避免折行遮挡人物面部；片尾字幕或标题卡留足至少 2 秒阅读时间。

## 3. 最小合法 Timeline v2 样例（防字段写错一次通过）

调用 `canvas_timeline_deliver`（外部 MCP 为 `canvas.timeline.deliver`）时，直接套用下面经过校验的最小结构（注意片段类型字段是 `kind`，字幕优先写 `lines` 数组）：

```json
{
  "version": 2,
  "durationMs": 4000,
  "output": {
    "width": 1080,
    "height": 1920,
    "fps": 30,
    "burnSubtitles": true,
    "normalizeLoudness": true
  },
  "tracks": [
    { "id": "v1", "kind": "video" },
    { "id": "s1", "kind": "subtitle" }
  ],
  "clips": [
    { "id": "c1", "trackId": "v1", "kind": "video", "nodeId": "shot-1", "startMs": 0, "durationMs": 2000, "sourceStartMs": 0, "fadeInMs": 200 },
    { "id": "c2", "trackId": "v1", "kind": "video", "nodeId": "shot-2", "startMs": 2000, "durationMs": 2000, "sourceStartMs": 0, "fadeOutMs": 400, "transitionIn": { "type": "crossfade", "durationMs": 400 } },
    { "id": "sub1", "trackId": "s1", "kind": "subtitle", "startMs": 0, "durationMs": 4000, "lines": ["第一行字幕", "第二行字幕"] }
  ]
}
```

## 4. 一键成片交付（`canvas.timeline.deliver`）

优先用 `canvas.timeline.deliver` 完成保存时间线、免费本地 FFmpeg 渲染并自动新建/绑定成片节点（内置助手与外部 MCP 均支持，回执形态略有差异）：

- **首次交付**：传 `expectedRevision`、完整 `timeline`、清晰的成片 `title`（重名时服务端自动加序号）。
- **局部镜头重做后重新渲染**：若剪辑结构、字幕与音轨无需改动，只传 `expectedRevision` 和 `refreshNodeIds: [<重做后的节点ID>]`（不要同时传 `timeline`），服务端只刷新对应片段的素材引用并重新渲染。
- **内置助手（`canvas_timeline_deliver`）**：同步等待渲染完成、自动绑定成片节点并一并导出可编辑工程 ZIP，返回 `status: "delivered"`、`nodeId` 与 `project` 工程回执；若返回 `incomplete`，只继续 `failedStep`（如单独补调 `canvas_project_export`），绝不重复渲染。
- **外部 MCP（`canvas.timeline.deliver`）**：发起异步免费本地渲染并返回 `renderTaskId` 与 `resultNodeId`；先用 `task.wait`（带 `canvasId` 与 `nodeId: resultNodeId`）等待渲染落盘绑定完成，再按需调用 `canvas.project.export` 导出可编辑工程 ZIP。

## 5. 交付前成片实检与汇报

1. **检查最终成片节点本身**：待渲染任务完成并绑定后，对交付返回的成片节点（内置助手为 `nodeId`，外部 MCP 为 `resultNodeId`）调用 `media.overview`（≤15 秒成片可直接带 `evidence: { startMs: 0, endMs: durationMs, modes: ["frames", "audio"], checks: true }`；更长成片分段抽帧 + `media.check`），确认：
   - 所有镜头按顺序平滑衔接，无黑屏、无静止卡帧、无意外裁切；
   - 字幕清晰可读、无错字和重叠；
   - 声音完整平衡，无突兀静音或截断。
2. **核对工程导出回执**：确认内置交付回执里的 `project` 或外部单独调用 `canvas.project.export` 返回了 `resourceId` 与 `bytes`。工具未返回工程文件时不要宣称已导出。
3. **简洁交付说明**：告诉用户成片在画布上的名称、总时长、画面与声音检查结论以及可编辑工程是否就绪，不暴露内部节点 ID 或工具名。
