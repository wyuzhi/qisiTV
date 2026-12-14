---
name: beeftv-h3-prompt
description: 使用 MiniMax H3 / H3 Max 等音视频同出模型在 BeefTV 创作视频时使用，指导英文结构化镜头提示词、原生音画同步及 T2VA/I2VA/FL2VA/L2VA/Ref2VA 节点配法。不适合 Seedance、Wan 3.0、Kling 3.0 等其他视频模型或纯剪辑交付。
---

# BeefTV H3 音视频提示词与节点配法

本技能用于在 BeefTV 画布中调用 MiniMax H3 / H3 Max 等音视频一体化视频模型时，写出可控、画面与声音同步、跨镜一致的镜头提示词，并把节点参数和连线配对。

## 1. 先核对当前模型目录能力与官方硬上限

动手配参数前，先调用 `model.catalog` 查看当前工作区实际启用的 H3 模型键、可选时长、分辨率、画幅和是否支持原生音频（`generateAudio`）及首尾帧/多图参考。不要凭记忆硬填不支持的时长或分辨率。

**官方 H3 硬上限参考**（具体以当前渠道 `model.catalog` 为准）：
- **时长与帧率**：单次生成 **4–15 秒、24fps** 原生音视频同步输出（BeefTV 官方渠道当前通常开放 **5–15 秒**，提交前以 `model.catalog` 返回范围为准）。
- **参考素材上限**：最多 **9 张参考图 + 3 段参考视频 + 3 段参考音频**，各模态独立计数，切勿超限塞入。
- **台词原样锁定**：所有口播台词放在引号内保持原文，**禁止模型改写、省略或概括台词**。

## 2. 提示词语言与结构规则

对 H3 系列模型，**画面、机位、动作、光线与声音设计优先用简洁具体的英文书写**；**角色口播对白与画面内需要显示的文字保持故事原语言**（例如中文对白写在引号内并标明说话人、语气与节奏）。

推荐按以下 5 段紧凑组织单条视频提示词（总长控制在 80–180 英文词，避免空泛形容词堆砌）：

1. **Shot & Camera（景别与运镜）**：明确单一主导机位与运动方式（如 `Medium close-up, slow dolly-in at eye level` 或 `Static locked-off wide shot`），避免在同一条 5 秒镜头里同时塞入推、拉、摇、环绕。
2. **Subject & Staging（主体与初始状态）**：锁定角色外貌特征、服装、道具、朝向和空间位置；如连接了参考图节点，用 `@[node:id]` 指代并在正文写明本镜的新动作起点与镜头角度。
3. **Action Beats（物理动作节拍）**：用可拍摄的动词写清楚「起势 → 核心动作 → 落点状态」。4–6 秒镜头只安排 **1 个主动作节拍**；8–12 秒镜头最多 **2 个连续因果节拍**，写清动作结束后主体停在什么姿态。
4. **Lighting, Texture & Atmosphere（光影与质感）**：交代光源方向、色温、景深和环境微动（如 `warm golden fireplace rim light, shallow depth of field, soft drifting dust motes`），代替 `masterpiece, 8k, hyper-realistic, stunning` 这类无效堆词。
5. **Audio & Music（原生声音设计）**：在 `canvas.node.configure` / `canvas.nodes.configure` 中设 `generateAudio: "true"`（注意为字符串 `"true"` / `"false"`）时，把声音分三层写清：
   - **Dialogue（对白）**：标注说话人、原语言台词与情绪节奏（如 `A cheerful young voice whispers in Mandarin: "圣诞快乐，小咪！"`），语速与镜头秒数匹配（中文约 4–5 字/秒，留出起止气口）。
   - **Foley & Ambience（拟音与环境声）**：与画面动作逐一对应的物理声响（脚步、纸张摩擦、铃铛轻响、壁炉柴火噼啪声）。
   - **Score（配乐）**：简述乐器与情绪（如 `gentle celesta and plucked acoustic strings`）；不需要背景音乐时明确写 `no background music, natural room tone only`。

## 3. 五种生成模式与高级参数在 BeefTV 中的配法

用 `canvas.node.configure` / `canvas.nodes.configure` 配置视频节点参数，并保持画布连线与帧角色一致；需要控制 H3 高级参数时可直接传 `promptExpansionMode`（`balanced` 均衡 / `quality` 高质量 / `fast` 快速 / `disabled` 关闭）、`seed`（整数随机种子，传 `null` 恢复随机）、`damageLevel`（`light` / `medium` / `heavy`）以及中间帧时间 `videoMiddleFrameTime`（秒）：

| 模式 | 适用场景 | 画布连线与配置要点 |
| --- | --- | --- |
| **T2VA**（文生音视频） | 全新空镜、独立高潮原型试拍 | 不连参考图；设 `generateAudio: "true"`、`size`（如 `16:9` 或 `9:16`）、`seconds`、`vquality`。 |
| **I2VA**（首帧图生音视频） | 已有构图准确的首帧图，或从上镜尾帧顺接 | 连首帧图节点 → 视频节点，显式设 `videoStartFrameNodeId`；若目录支持自适应画幅，设 `size: "adaptive"` 紧贴首帧比例。提示词**从首帧画面里的现有姿态直接开动**，不重写与首帧矛盾的站位。 |
| **FL2VA**（首尾帧桥接） | 两个已确认画面之间的可控过渡 | 连接两张图 → 视频节点，分别设 `videoStartFrameNodeId` 与 `videoEndFrameNodeId`。提示词重点写清**中段运动轨迹、速度变化与声音衔接**，不要在起止描述里推翻首帧或尾帧构图。 |
| **L2VA**（尾帧倒推） | 已知高潮镜开场帧，倒推前序铺垫镜头 | 连接目标尾帧图 → 视频节点，只设 `videoEndFrameNodeId`（不设 `videoStartFrameNodeId`）。提示词写清**主体与机位如何从铺垫状态自然抵达尾帧的准确站位、视线与光线**；若当前渠道模型目录不支持单尾帧，改先生成一张匹配开场图走 FL2VA。 |
| **Ref2VA**（主体参考生视频） | 保持同一角色/道具跨镜一致但换机位构图 | 连接角色/场景参考图 → 视频节点，按官方 Ref2VA 字段依次写清 **Reference Mapping（`@[node:id]` 锁定谁的脸/装束/道具）+ Scene（新布景光影）+ Camera（新景别运镜）+ Action（动作起止）+ Audio（对白/拟音/配乐）**；不要把角色设定图当首帧构图锁定。 |

## 4. 八类风格速选锚点（对照官方 `MiniMax-H3/skills`）

定调时挑 1 套风格词落进 Lighting & Texture，不要混搭两套冲突画风：
- **电影实拍**：`35mm anamorphic film look, motivated practical lighting, subtle film grain, shallow DOF`
- **竖屏短剧**：`9:16 vertical close-up framing, crisp skin texture, expressive eye light, clean room tone`
- **2D 日漫/国漫**：`2D cel-shaded anime cinematography, crisp linework, atmospheric rim light, hand-painted background`
- **3D 风格化动画**：`stylized 3D animated feature lighting, soft subsurface scattering, playful expressive squash-and-stretch`
- **商业产品广告**：`high-speed commercial tabletop cinematography, controlled specular reflections, crisp foley macro sound`
- **自然/科技纪录**：`handheld documentary telephoto lens, natural ambient light, authentic location sound, zero studio gloss`
- **暗黑奇幻/特效**：`chiaroscuro high-contrast lighting, volumetric mist, grounded physical VFX debris, sub-bass ambience`
- **MV/卡点视觉**：`rhythmic match-cut framing, kinetic camera tracking synced to percussion beat, bold color palette`

## 5. 避坑清单

- **动作与时间匹配**：不要在 5 秒镜头里安排多场换景或三段复杂动作，防止加速抽搐或跳帧。
- **景别视野与动作高度匹配**：单镜头 5 秒内所有核心动作必须落在同一机位视野里；遇到跨空间高度的两段动作（如脚踝高度踩水坑 → 头顶撑开雨伞），不要把机位锁死在局部低角度，应给足中景/全身景别或拆成两镜切镜，否则第二段动作易出画或穿帮。
- **首帧图与提示词一致**：I2VA / FL2VA 模式下，首帧已经存在的服装、道具和光线不要在提示词里改色改款式；只描述随时间发生的变化。
- **物理因果明确**：道具拿走、门打开、灯点亮后，明确写出结果状态，避免道具复制或穿模。
- **文字极简**：画面中确需出现招牌/贺卡文字时只保留短词并注明字体、材质与位置，避免长段密集文字。
- **生成后必须审片**：视频生成完成不等于音画合格，结合 `beeftv-media-review` 核对画面连贯性、对白口型与环境声是否自然。
