# 爆款视频复刻实操细则（路线 A/B/C 拆解、试样与交付）

本文件为 `viral-video-clone` 的细则附录，在做深度视听拆解、路线 A 共享三卡建表、480p 试样验收或音画互斥交付时按需查阅。

## 1. 输入素材核对与主体卡放上画布

1. 调用 `media.overview` 读取原片真实 `version` 与 `durationMs`；优先直接复用用户通过聊天框 `+ → 资产库`、`@` 提及（`@[asset:<id>]`）或画布主体卡传入的角色/场景/商品素材，不要求用户下载重传。
2. **区分放上画布的方式（防留空幽灵节点）**：
   - 普通图片/视频/音频素材用 `canvas.node.bind_asset` 绑定到同类型参考节点；
   - **主体卡（角色卡/场景卡/道具卡 `entity`）必须直接用 `asset.entity.upsert(id=..., placeOnCanvas=true, expectedRevision=...)`**（可选 `expectedVersion` 取自 `asset.get` 正整数版本，勿传 64 位 sha256），严禁建普通图片节点后试图 `bind_asset` 绑定主体卡。
3. 调用 `model.catalog` 核对真实 `operations`（`replace_element`、`style_transfer`、`inpaint`、`reference_to_video`、`image_to_video`）、分辨率档位与单段参考视频时长上限（15s 模型输入须 ≤14.8s 防临界拒单）。

## 2. 路线 A / 路线 B 深度视听拆解（严禁盲拆/聋拆）

1. **客观检测与自动拆镜（免费本地 FFmpeg）**：
   - 调用 `media.check(expectedVersion=..., detectScenes=true)`（动作快切设 `sceneThreshold: 0.25–0.3`）取得 `sceneCutsMs`、`silenceIntervals`、`blackIntervals` 与响度。
   - 对 10 秒以上多镜原片，优先直接调用 **`canvas.video.split_shots`**（本地免费，自动去抖闪白连帧，一键切出子视频、代表关键帧并生成初始分镜表）；补抽单帧用 `canvas.video.extract_frames`；去硬字幕或水印作干净参考用 `canvas.video.smart_erase`（先 `estimateOnly: true` 询价）。
2. **逐字台词提取（`media.transcribe`，本地默认免费）**：提取带时间码的 `segments` 与 `srt`，标出前 3 秒钩子句、喊招/情绪爆点、冲突转折与结尾 CTA。
3. **动态看片（分段 `media.review(mode="video")`，每段 ≤15 秒）**：记录连续动作、机位运镜、快切密度、特效演进、人物表情口型，以及 **空间三层环境密度**——前景（遮挡/飞溅/武器/尘石侵入物）、中景（对手/怪兽群/群演/载具及互动对抗）、背景（建筑地标/地形/天象氛围）。
4. **真听原声（`media.review(mode="audio")`）**：若 `media.transcribe` 未配置/为空，或 `media.review(mode="video")` 未读到内嵌音轨，必须分段补调 `media.review(mode="audio")` 听 WAV 音轨。**未听过音轨前，严禁断言「原片无台词 / 无对白」**。
5. **交付《原片拆解》+「保留 / 替换清单 + 参考素材职责映射表」**：默认对齐原片完整时长与环境密度，严禁擅自把 30 秒缩水成 15 秒或把群战变成单人空场地摆拍缩水。

## 3. 路线 A 共享三卡锚点与多图连续出片

1. 调用 `project.bible.update` 固化主角、对手/怪兽群像、场景光影与声音规范。
2. **路线 A 必建三类共享一手视觉母卡**：① 主角定妆/主体卡；② **共享场景卡**（锁全片地标、地形与光影）；③ **共享对手/怪兽群像卡**（锁压迫感与数量密度）。
3. 复用 `canvas.video.split_shots` 初始分镜表精修，或调用 `canvas.script.prepare` / `canvas.script.rows.append` 新建（用 `assetBindings: [{ nodeId, role }]` 绑定资产）。
4. **多图 `reference_to_video` 替代孤立首帧 I2V**：每段 10–15s 节点同时连入主角卡 + 共享场景卡 + 共享对手卡（跨段衔接用 `canvas.video.extract_frames(preset="first_last")` 抽尾帧桥接），严禁每段重抽互不认识的孤立单图首帧。
5. 固定角色配音锁 1 份约 **5 秒** 无 BGM 干净参考音频；画面过关但声音不满时用 `canvas.video.separate_audio` 拆轨只重配音频，不重抽好画面。

## 4. 480p 试样验收、升清与音画互斥交付

1. **480p 低成本试样**：
   - 路线 C：`videoEditOperation: "replace_element"` + `size: "adaptive"`（编辑模式时长自动沿用源视频，勿传负数 `seconds`）或 `reference_to_video` 跑 1 条 `480p` 试样（长片可先本地拆镜截前 14.8s 试样验证换角与配音，再跑整段 30–45s）。
   - 路线 A：先出开场高能钩子段与核心高潮动作/喊招段 `480p` 试样。
   - 按目标模型对应提示词技能（如 `seedance-clip-writer`、`beeftv-wan3-prompt`、`beeftv-h3-prompt`、`beeftv-kling3-prompt`）写作，需要时间线统一烧录字幕时显式写 `no subtitles, no captions, no on-screen text`。
2. **提议波次干净与双验收**：
   - 查 `generation.estimate` 后经 `canvas.generation.propose` / `submit` 并 `task.wait`；普通提议 `productionNodeIds` 只列未完成节点，原地升清或返修已完成节点须单独设 `regenerate: true`。
   - 用 `media.overview`、`media.check` 与 `media.review(mode="video")`（未读到音轨补 `mode="audio"`）核对换角彻底度、无外语串声、环境密度无退化、口型清晰与无乱印字。
3. **保表演升清与出海处理**：
   - `480p` 表演与构图达标后，优先 `canvas.media.upscale`（视频默认 `FlashVSR+` 2× 升 1080p，图片默认 `SeedVR2` 2×）原地升清；需重绘高纹理再切高清档（`720p` / `768p` / `1080p`）。
   - 清原片角标水印用 `canvas.video.smart_erase(eraseType="watermark", eraseMethod="custom", watermarkModel="basic")`；出海多语种译配走 `seed-audio-1.5-video-translation`（30 语种，空 prompt）或先 `seed-audio-1.5-stem-separation` 保留原 SFX 再叠配音。
4. **音画互斥与实测字幕对齐**：
   - **另配独立 BGM 时**，视频提示词必须显式写 `无背景音乐（无BGM），仅保留对白与现场拟音`；BGM 生成后先 `media.review(mode="audio")` 找高潮段并用 `sourceStartMs` + `durationMs` 对齐终片爆点。若视频已原生输出完整配乐，不再叠第二条 BGM。
   - **字幕时间戳以实测音频为准**：写入字幕轨前必须对最终成片先做一次本地免费 `media.transcribe`（或 `media.review(mode="audio")`）取真实出声毫秒，严禁套用脚本估算秒数。
   - 严格按 `metadata.durationMs` 与 `beeftv-timeline-deliver` 编排交付（路线 C 局部替换按 `[startMs, endMs]` 无损回插原片），终片过 `media.check` + `media.review` 后交付。
