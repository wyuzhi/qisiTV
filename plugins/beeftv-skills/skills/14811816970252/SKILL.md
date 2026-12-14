---
name: 14811816970252
description: 当用户希望在 BeefTV 中把一句创意或现有剧本从头制作成完整短片（含分镜、定妆锚点、音视频生成、字幕与剪辑交付）或做多镜改稿时使用。不适合只要单张图片/单个视频的简单请求、第三方 API 接入（走 beeftv-ecosystem）或纯画布操作答疑（走 beeftv-canvas-guide）。
---

# 剧本资产视频一条龙创作

在 BeefTV 当前项目里，把用户的一句创意或现有剧本做成可播放、可继续编辑的高品质短片。只做用户要求的范围：要分镜就交付分镜，要完整短片就一路推进到视觉锚点、首帧质检、视频、声音、BGM、字幕与剪辑交付；已有合格素材优先复用。

## 制作铁律

- 先看 `<beeftv_studio>` 与已有素材（仅在需要完整长文或时间线明细时再调 `canvas_get`），用户给过的信息不重复追问，未指定且不影响目标的细节自行决定并简短说明；仅在缺少关键输入、用户要求看方案、方向需变更或付费生成待确认时暂停。
- 用 `plan_update` 维护简短计划（等待确认、关键阶段完成或遇阻时更新）；按真实结果区分草稿、生成中、已保存与已交付，绝不把写完提示词或供应商成功当成已交付。
- 模型与参数一律来自 `model_catalog`，费用只报当前提案 `estimate`；付费生成必须走当前产品的提案与确认入口，用户改稿时保留已合格成品，绝不覆盖用户手改内容。

## 0. 导演调度器（零成本简报 + 按需组合技能 + 选模常识）

作为全片总导演，按当前片子的真实需要**用 `skill_load` 组合专业技能**，并结合 `model_catalog` 返回的 `directorGuidance`（`role`、`bestFor`、`cautions`、`costTier`、`sampleResolution`、`recommendedSkillId`）做决策：
- **宽泛命题先做 0 元导演简报**：若用户只给一句开放创意且未指定画风/节奏/时长（也未要求立刻全自动开拍），先花 0 元用 4–6 行确认风格包、三段剧情弧与低清试样策略，再建画布；已给明确剧本或直拍指令则直接推进。
- **定风格与去 AI 味**：先 `skill_load("beeftv-director-styles")` 选定一套风格包作为全片「视觉圣经」。
- **角色/场景三视图锚点**：有跨镜主角、产品或主场景时，按需 `skill_load("ai-drama-reference-art")` 写清三视图与材质锁脸词。
- **按所选模型加载专属提示词技能**：查完 `model_catalog` 后，若 `directorGuidance.recommendedSkillId` 非空（如 H3 对应 `beeftv-h3-prompt`、Seedance 系列对应 `seedance-clip-writer`、Wan 3.0 对应 `beeftv-wan3-prompt`、Kling 3 对应 `beeftv-kling3-prompt`、Seedream 对应 `beeftv-seedream-prompt`、Seed Audio 1.5 对应 `beeftv-seed-audio-prompt`），必须先 `skill_load` 再写词；多镜低预算/预演优先用 `480p` 试样档（如 `seedance-2.0-mini` / `seedance-2.0-fast`）。
- **高连贯单核高潮短片**：围绕核心反转/高潮爆点展开时，配合 `skill_load("beeftv-climax-first")` 先打磨高潮镜再免费抽首尾帧双向接镜。
- **烧 GPU 前 0 元门禁与 `promptWarnings` 清零**：配置或改词（`canvas_node_configure` / `canvas_nodes_configure` / `canvas_node_update`）返回 `promptWarnings` 时，须在 `canvas_generation_propose` 前按 `fixHint` 清零；多镜短剧开拍前可结合 `beeftv-drama-precheck` 第 0 节核对 180° 轴线与 AI 废卡雷区。
- **审片修复与成片交付**：审片排错配合 `beeftv-media-review`（单变量外科微调，不推倒重写），精剪交付配合 `beeftv-timeline-deliver`（混用偏响音轨务必开 `normalizeLoudness: true`）。

## 四阶段制作主骨架

1. **定故事、创作圣经与三层声音**：
   - 拆出「开头钩子 → 中段推进/转折 → 结尾余韵」的景别起伏节拍，通过 `project_bible_update` 写入全片视觉圣经与 `productionPolicy`（锁定 `primaryVideoModel`、`draftVideoModel`、`imageModel`、`firstHandAnchorsOnly: true` 与多角色 `stagingRules`；定妆验收定稿后再 `locked: true`）。
   - 全剧主表演镜不无故跨厂混切视频模型，所有分镜首帧只挂一手母图（严禁拿上一镜视频截帧链式参考）。
   - 三层声音同步规划：统一音色旁白/对白、模型原生环境声与音效（`generateAudio: "true"`）、独立情绪 BGM。
2. **先定视觉锚点，再批量铺分镜**：
   - 画布从左到右分栏：视觉设定区（剧本 + 定妆三视图 + 场景锚点）→ 首帧列 → 视频列 → 旁白/BGM 区 → 成片交付区。
   - 跨镜主角/产品/主场景必须先生成并验收 1–2 张低成本视觉锚点图，再用 `canvas_script_prepare` 一次写入分镜与首帧/视频草稿、参数、行绑定及参考连线；严禁把 2×2/3×3 多视图直接连给视频节点。
3. **分阶段把关与 480p 试样漏斗**：
   - 按「锚点图验收 → 全部首帧质检修瑕（有瑕原地 `canvas_generation_regenerate`）→ 视频/声音批量生成」推进，绝不把未验首帧送进昂贵视频生成。
   - 若目录标有 `directorGuidance.sampleResolution`（如 `480p`）且本批 ≥2 条中高档位/复杂动作镜头，先 `480p` 试样锁表演，过关后优先用 `canvas_media_upscale`（2× 升 1080p）原地保演技升清。
4. **剪辑混音、实测终审与交付**：
   - 按成功节点真实 `metadata.durationMs` 排轨，优先一次 `canvas_timeline_deliver` 完成保存、免费本地渲染、成片绑定与可编辑工程 ZIP 导出；再用 `media_overview`（带 `evidence`）/ `media_review` 实查画面、字幕与声音后简洁交付（不暴露内部工具名与 ID）。

## 随包实操细则（按需用 `skill_file` 读取）

- `references/production-playbook.md`：角色定妆派生四件套、分镜连线与首尾帧防坑规则、480p→超分漏斗与审片细则、三层混音音量数值及短剧出海链路。
