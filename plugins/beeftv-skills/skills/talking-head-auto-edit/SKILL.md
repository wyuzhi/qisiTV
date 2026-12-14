---
name: talking-head-auto-edit
description: 当用户已有 1–5 分钟真人干口播原片，需要免费做可调阈值静音去气口、词级转写与多行字幕烧录，并按需规划无声 H3 B-Roll 以 L-cut 覆盖升级节奏时使用。不适合多镜头剧情片普通合片交付（走 beeftv-timeline-deliver）或爆款特效片复刻（走 viral-video-clone）。
---

# 口播视频自动精剪包装工作流

本技能针对 1–5 分钟干口播原片，采用「先免费完成去气口精剪 + 字幕烧录导出，再按需用无声 H3 B-Roll 升级视觉节奏」的两段式策略：先零成本交付一条节奏利落的可发成片，再把有限算力精准用在最能拉高完播率的 4–6 段枯燥口播上。

## 1. 原片体检、可调阈值静音检测与词级转写（免费阶段）

1. 确认 1–5 分钟口播视频已位于当前画布节点，先调用 `media.overview` 取得真实 `version` 与 `durationMs`。
2. 调用 `media.check`（传 `expectedVersion`）检测响度与气口静音：
   - 口播去停顿推荐显式传 `silenceMinMs: 350`（范围 `100–5000`，过滤正常句内换气、只抓明显停顿与卡壳空白）；
   - 先观察返回的 `meanDb` / `peakDb` 与 `silenceIntervals`：若原片存在环境底噪导致静音漏检，可把 `silenceNoiseDb` 上调至 `-28` 到 `-22` dB 复测；若原片人声较轻被误判，可下调至 `-42` 到 `-38` dB（允许范围 `-60` 到 `-10` dB）。
3. 调用 `media.transcribe` 并传 `wordTimestamps: true` 获取逐字稿、`segments` 与 `srt`：
   - 当返回 `wordTimestampsAvailable: true` 时，结合 `words` 词级时间戳与 `silenceIntervals` 精确定位口误、重复起句和无效语气词；
   - 当本地或上游不支持词级时间戳（`wordTimestampsAvailable: false`）时，正常使用返回的 `segments` 与 `silenceIntervals` 同样可完成高质量精剪，关键切口用 `media.inspect(mode="audio")` 听取确认。

## 2. 免费跳剪排轨、多行字幕烧录与初版导出

1. 剔除长静音空白与明显口误段落，生成干净的保留片段列表（相邻发言段之间保留约 `120–200ms` 自然呼吸留白，避免切得过紧发硬）。
2. 调用 `canvas.timeline.update` 构建时间线 v2（毫秒单位）：
   - 按保留段依次排布 `video` 片段（精确填写 `sourceStartMs` 与 `durationMs`），首尾加 `fadeInMs: 120` / `fadeOutMs: 250` 防止切口爆音；
   - 按跳剪后的新时间轴对齐口播逐字字幕，将短句按 `lines` 字符串数组写入 `subtitle` 轨（中文每行控制在 14–16 字内、英文适中），`output.burnSubtitles` 设为 `true`。
3. 调用 `canvas.timeline.deliver`（或 `canvas.timeline.render` + `canvas.task.bind`）发起**免费本地 FFmpeg 渲染**并 `task.wait` 等待将 MP4 成片绑定到画布节点；按需用 `canvas.project.export` 导出可编辑工程 ZIP，或用 `file.export` 导出 `.srt` 字幕与文字精剪脚本。
4. 对初版成片调用 `media.check` 与关键点 `media.inspect` 核对无黑帧、切口无爆音、字幕同步清晰，先向用户交付这条免费精剪成片。

## 3. 诊断 4–6 段枯燥口播并提出无声 H3 B-Roll 升级方案

免费初版交付后，结合逐字稿与画面节奏，主动挑出 **4–6 个画面单一、最适合插空镜或示意画面的口播区间**（如讲述抽象概念、列举生活场景、对比前后效果或提到具体物件，每段 4–5 秒，总计约 **20–25 秒**）：

1. 向用户列出清晰的 B-Roll 提案表：精确成片时间点、对应口播金句、建议插入的画面内容。
2. 调用 `model.catalog`（优先 `minimax-h3-beeftv` 等 H3 系列模型）与 `generation.estimate` 给出 `480p`（试样）或 `768p`（正式）的透明预估费用，**等待用户明确确认后再启动生成**。

## 4. 生成无声 B-Roll 并以 Timeline v2 标准 L-cut 无缝叠入

1. 用户批准后，为确认的 4–6 个段落创建视频节点，用 `canvas.nodes.configure` 配置 H3 模型、匹配口播画幅、`seconds: "5"` 与目标 `vquality`；按 `beeftv-h3-prompt` 写出高质感纯视觉空镜/演示动作提示词。若当前模型支持关闭声音则设 `generateAudio: "false"`；若线路默认带声，后续在时间线将 B-Roll 片段静音处理，绝不干扰原口播人声。提交生成并用 `task.wait` 等待，经 `media.overview` 逐段验收画面。
2. **标准无重叠 L-cut 排轨（严守 Timeline v2 可见画面不可重叠规则）**：
   - 先对原口播视频节点调用 `canvas.video.separate_audio` 免费拆出「独立音频节点」与「静音视频节点」；
   - 在 `audio` 轨上连续保留全部跳剪后的原口播人声片段（人声流畅不中断）；
   - 在 `video` 轨上，于每个 B-Roll 覆盖时间段将静音口播画面切开并**替换为对应的 B-Roll 视频片段**（同时将 B-Roll 片段 `volume` 设为 `0`，保证同一时间点只有一层可见画面），完整保留字幕轨。
3. 调用 `canvas.timeline.deliver`（或 `canvas.timeline.update` + `canvas.timeline.render`）重新免费渲染并将最终包装 MP4 成片绑定到画布节点，经 `media.overview` / `media.check` 核对人声连贯、B-Roll 切入自然与字幕清晰后交付；按需用 `canvas.project.export` 导出工程 ZIP，或用 `file.export` 导出最终 `.srt` 字幕与口播文稿。
