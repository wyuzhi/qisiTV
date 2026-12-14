# 短片全链路制作实操细则（按需参考）

本文件为 `14811816970252` 的细则附录，在进入视觉锚点派生、批量分镜连线、分阶段质检或混音成片交付时按需查阅。

## 1. 角色定妆与视觉资产派生四件套

已有合格定妆母图后，优先派生复用而不是反复文生图重抽换脸：
- **真透明抠图换底 / 拼装**：`birefnet-beeftv`（核验透明底以 `media_overview` 的 `hasTransparentPixels` 为准）。
- **前后景分层拆层**：`Seedream 5.5` 配置 `seedreamMode: "layers"`（输出背景层 + 主体层 + 道具层）。
- **表情 / 打光 / 3D 多角度单变量微调**：`Seedream 5.0 Pro`（单轮只改一处并写明其余区域保持不变）。
- **严格锁脸局部换装**：`GPT Image 2.6` 蒙版重绘。
- **低分辨率定妆或裁切图提清**：`canvas_media_upscale`（默认自部署 `SeedVR2` 2×）无损提清后再连入视频首帧。

## 2. 分镜表、参考连线与首尾帧硬规则

1. **一次写入分镜与草稿**：短片分镜只填本次必需字段，新作品直接用 `canvas_script_prepare` 传 `script: { title, rows }`（可配统一 title 模板）一次写入分镜并准备草稿、参数、行绑定及参考连线；已有分镜单行调整用 `canvas_script_row_update`（自动同步未手改草稿），新增/删除行用 `canvas_script_rows_append` / `canvas_script_row_remove`，批量改参数用 `canvas_nodes_configure`。
2. **主体卡与跨镜一致参考连线**：同一商品、角色或场景需要跨镜一致时，先生成并验收视觉锚点/主体卡，再优先按镜写入分镜行的 `assetBindings: [{ nodeId, role? }]`（自动连线并记录主体卡版本快照）；全片共用参考再传 `canvas_script_prepare.referenceNodeIds`。空草稿不是可用参考，同批并发任务不能互相依赖尚未产出的图片，依赖图必须无环。
3. **单图首帧与多视图防误连**：
   - 视频使用单张图片时默认作为首帧；H3 系列在普通图生视频且未另指定帧角色时把一张图作为首帧、两张图作为首尾帧，画幅随图片，改视频画幅不能拉伸首帧。
   - **严禁把 2×2 / 3×3 角色设定多视图直接连给视频节点当作外观参考**；如需单格先调用免费本地 `canvas_image_split_grid` 拆成独立单图节点。
   - Seedance 2.0 / 2.5 与首尾帧 `image_to_video` 模式下，严禁把多余参考图连到已绑定 `videoStartFrameNodeId` 的视频节点。
   - 角色三视图只连给各镜首帧图片节点，视频节点只连本镜构图正确的首帧；此规则不用于多素材参考模式（如全能参考 `reference_to_video`），也绝不声称完成工具未提供的模式切换；同场景连续镜头可在上一镜完成后用免费 `canvas_video_extract_frames(preset="last")` 抽尾帧衔接。
4. **道具转移与动作起止状态**：参考图只锁身份与外观，后镜须另写起止状态；取下、转移或交出道具后原位置必须为空，不能沿用参考图旧状态复制出第二份。动作首帧表示动作开始前状态，单次动作写清发生一次后停止的结果。
5. **高级参数显式配齐**：若所选视频模型支持提示词增强（如 H3 系列），在 `canvas_nodes_configure` 中显式配置 `promptExpansionMode`（如 `balanced` 或 `quality`）。

## 3. 分阶段质检与 480p → AI 超分漏斗

1. **锚点图 → 首帧 → 视频三级把关**：
   - 先生成并验收 1–2 张视觉锚点图（`media_overview` 看图取 `version`，需查细节再传 `expectedVersion` 调 `media_inspect`），合格后再连线到下游全部首帧。
   - 首帧就绪后逐张检查人物脸、衣、手部结构与招牌文字拼写；有瑕疵的单镜首帧立即原地 `canvas_generation_regenerate` 重修（几分钱成本），全部过关后再批量生成视频、旁白与 BGM。
2. **480p 试样锁表演 → AI 超分 2× 升 1080p**：
   - 当所选视频模型在 `model_catalog` 标有 `directorGuidance.sampleResolution`（如 `480p`）且本批包含 ≥2 条中高档位视频或复杂动作镜头时，优先先用 `480p` 试样验证表演、物理与运镜。
   - 表演过关后优先用 `canvas_media_upscale`（默认自部署 `FlashVSR+` 2× 升清 1080p）原地保演技升清，省 40%–60% 成本且不换掉已通过的演技；仅需重绘高纹理细节时才切高清档重出。
3. **批次推进与局部返工**：
   - 用户要求一次性全批确认时，在 productionNodeIds 列出全部计划素材、`nodeIds` 只列依赖已就绪的首批；任务已有 ID 时用 `task_get` 查原任务，不因等待或断线重复下单。
   - 发起返工提案或 `canvas_generation_regenerate` 时，**只列有证据缺陷的节点**，绝不把已合格节点重复塞进返工批次。
4. **最小必要审片**：
   - 顺序剪辑且完整旁白入轨时，成功绑定节点的 `metadata.durationMs` 即真实时长，声音与连续画面检查集中到最终成片一次取证，不逐份重复审源素材。
   - 用 `media_review` 审带内嵌音轨的视频（`hasAudio: true`）时优先 `mode="video"` 一次看画面听声音；若审片模型未读到内嵌音轨或需细核原片台词/拟音/配乐，对同区间补调 `mode="audio"` 听提取出的 WAV 音轨（独立音频节点直接用 `mode="audio"`）。

## 4. 三层声音混音、时间线交付与出海链路

1. **三层声音规划与混音比例**：
   - 统一音色旁白/对白：所有旁白音频节点锁定同一个 `audioVoice` 与一致的 `audioSpeed`、`audioFormat`，按实际时长入轨；中文口播按 3.5–4.2 字/秒规划，长句缩短或延长镜头不靠硬塞。
   - 原生环境声与音效：选目录明确支持声音的模型，显式配置 `generateAudio: "true"`，把环境声与动作音效写入视频提示词（分镜文字不会自动发声）。
   - 混音层次：旁白清晰突出（音量约 `1.0`），BGM 在旁白期间柔和压低铺底（`0.15–0.22`），开场/气口/结尾适当抬升（`0.45–0.60`）并配淡入淡出；视频原生环境音若压过旁白则压低（`0.25–0.40`）。
2. **多行字幕与时间线一键交付**：
   - 多行字幕在字幕 clip 使用 `lines` 字符串数组，由工具写入真实换行，不把 `\n` 字面写进正文；片尾留足阅读时间。
   - 优先一次 `canvas_timeline_deliver` 提交 `expectedRevision`、完整 `timeline`（含 `output.width/height/fps`）与成片 `title`，一步完成保存、免费本地渲染、成片绑定与可编辑工程 ZIP 导出；若 `pending`/`incomplete`，保留 `receipts` 原任务只续查或续跑 `failedStep`，不重复渲染。
   - 交付工具返回 `project` 成功回执后不再重复调 `canvas_project_export`；未返回工程回执时不可声称已导出工程 ZIP。
3. **成片终审**：
   - 已知 ≤15 秒成片区间时，优先一次 `media_overview` 传 `evidence: { startMs, endMs, modes, checks: true }` 拿同份字节的真实证据（构图/字幕用 `frames`，连续动作/接点用 `video`，声音用 `audio`），长片按明确区间分段核验。
4. **音画重构与短剧出海**：
   - 保留原片物理拟音重配音：先用 `seed-audio-1.5-stem-separation` 拆出纯净 SFX/伴奏，再走 `seed-audio-1.5-video-dubbing` 或时间线叠加新配音。
   - 清理硬字幕/水印并 30 语种译配：先用 `canvas_video_smart_erase` 去硬字幕（`standard` + OCR）或框选角标水印（`custom` + `basic`），再走 `seed-audio-1.5-video-translation`（留空 prompt）。
