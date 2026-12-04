<p align="center">
  <img src="assets/readme/beeftv-wordmark.svg" width="640" alt="BeefTV — High-performance, lightweight, AI-native video workspace">
</p>

<p align="center"><strong>High-performance · Lightweight · AI Native</strong></p>

<p align="center">
  面向 AI 时代的视频创作工作台。<br>
  在一个自由画布中连接创意、模型与素材。
</p>

<p align="center">
  与 BeefTV Agent 一起推进创作，用 Skills 扩展方法，用工作流复用过程。<br>
  从分镜、素材到成片，让创作可以继续编辑、迭代和积累。
</p>

<p align="center">
  <a href="https://github.com/glanderness/BeefTV/stargazers"><img src="https://img.shields.io/github/stars/glanderness/BeefTV?style=flat-square&amp;logo=github&amp;label=Stars&amp;labelColor=303030&amp;color=E86C36" alt="BeefTV GitHub Stars"></a>
  <a href="https://github.com/glanderness/BeefTV/releases/latest"><img src="https://img.shields.io/github/v/release/glanderness/BeefTV?style=flat-square&amp;label=Release&amp;labelColor=303030&amp;color=525252" alt="BeefTV 最新版本"></a>
  <a href="QUICKSTART.md#下载与首次打开"><img src="https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows-525252?style=flat-square&amp;labelColor=303030" alt="桌面版支持 macOS 和 Windows"></a>
  <a href="QUICKSTART.md"><img src="https://img.shields.io/badge/Workspace-Local--first-525252?style=flat-square&amp;labelColor=303030" alt="本地优先工作区"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Source%20Available-525252?style=flat-square&amp;labelColor=303030" alt="源码可用，许可范围见 LICENSE"></a>
</p>

<p align="center">
  <a href="https://beeftv.cn/"><img src="assets/readme/button-website.svg" width="180" alt="访问 BeefTV 官网"></a>
  <a href="https://github.com/glanderness/BeefTV/releases/latest"><img src="assets/readme/button-download.svg" width="175" alt="下载 BeefTV 桌面版"></a>
  <a href="https://beeftv.cn/assets/beeftv-wecom-qr.png"><img src="assets/readme/button-community.svg" width="185" alt="扫码加入 BeefTV 社群"></a>
  <a href="https://x.com/beefnoode"><img src="assets/readme/button-x.svg" width="180" alt="在 X 关注 @beefnoode"></a>
</p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="#最近更新">最近更新</a> ·
  <a href="#产品演示">产品演示</a> ·
  <a href="#工作流">工作流</a> ·
  <a href="#beeftv-agent">Agent</a> ·
  <a href="#skills">Skills</a> ·
  <a href="docs/content/docs/overview/features.mdx">功能清单</a> ·
  <a href="QUICKSTART.md">开始使用</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

## 最近更新

- **[v2.8.1](https://github.com/glanderness/BeefTV/releases/tag/v2.8.1)** — 推出多项目创作工作台与全局统一设置中心（`⌘,` / `Ctrl+,` 直达）；新增本地文件夹 / NAS 只读挂载、一键智能抠图、超分模型切换、视频批量生成（最多 15 条）、微短剧过审预检与本地合规角标、6 款完成提示音及视频底栏有声/静音切换；外部 MCP 支持 Antigravity 与飞书 / Blender / DaVinci / Cua Driver 预设，桌面网络默认改为直连。
- **[v2.8.0](https://github.com/glanderness/BeefTV/releases/tag/v2.8.0)** — 接入 Seed Audio 1.5 全套音频能力（音色合成、音频分轨、视频配音与 30 语种视频翻译配音）；推出全新 Agent 创作启动页、预算内免打断三档执行模式与设定集参考图绑定；画布新增节点大纲、输入框「/」快捷技能菜单、拖拽节点进对话及多版本并排对比选优，并修复 Windows 右键黑屏与添加模型服务弹窗滚动异常。
- **[v2.7.0](https://github.com/glanderness/BeefTV/releases/tag/v2.7.0)** — 升级内置创作助手导演调度、画布实时跟随、5 套风格模板与标注/时间点局部返工；时间线补齐快捷键、自动左移、一键自动字幕与 FCPXML 工程导出，开放时间线插件扩展与外部素材库；同时补齐样片转成片费用确认，并修复本地渲染卡在 30%、3D 模型上传取消闪退、批量传图超时与视频静音开关失灵等问题。
- **[v2.6.3](https://github.com/glanderness/BeefTV/releases/tag/v2.6.3)** — 升级画布模型参数面板与选择器：新增四列比例网格、自定义宽高、常用模型置顶与隐藏（刷新与重启不丢失），支持多格式图片、视频联网搜索及自定义渠道一键套用能力模板；同时修复失败任务「重新生成」偶发被误拦、系统时间不准报错提示不清，以及异常任务长时间卡在恢复中反复查询的问题。
- **[v2.6.2](https://github.com/glanderness/BeefTV/releases/tag/v2.6.2)** — 新增内置助手联网搜索与网页文档读取能力：使用 BeefTV 官方算力开箱可用，自带 Key 用户可在「账号设置 → 通用设置 → 联网搜索」配置 DeepSeek、Tavily、Exa 或自定义搜索服务，并兼容本机与代理环境；同时支持把第三方 API Key 和接口文档直接交给助手完成模型渠道配置、安装插件与技能，并修复切换存储目录后已装用户插件失效的问题。

[查看全部版本与详细说明](https://github.com/glanderness/BeefTV/releases)

## 特别鸣谢

感谢支持 BeefTV 持续发展的合作伙伴、赞助商与客户。

如果你也想赞助 BeefTV 开源项目，为 AIGC 开源社区做一份贡献，可以具体参考[商用授权和赞助](#商用授权和赞助)。

<table>
  <tr><th width="26%" align="center">鸣谢对象</th><th align="center">介绍</th></tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-ll2.png" width="32" height="32" alt="ll2.cn 图标"><br><strong>ll2.cn</strong></td>
    <td><a href="https://hub.ll2.cn?p=rw6t">ll2.cn</a>｜自营算力底座 · 官方直签批价。MiniMax-H3 0.05 元/秒（自部署 768P 满血）；deepseek-v4.1-flash 官方 4 折；Seedance 系列 7 折起；超分 0.018 元/秒；Vega系列 6折起。</td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-ysdui.png" width="32" height="32" alt="银盛·云枢壹算图标"><br><strong>银盛·云枢壹算</strong></td>
    <td><a href="https://www.ysdui.cn/">银盛·云枢壹算</a>是银盛通信有限公司旗下的企业级一站式 AI 服务平台，为企业提供算力支持与 AI 产品解决方案。感谢银盛·云枢壹算为本项目提供的算力支持与生态扶持。</td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-infistar.png" width="32" alt="Infistar.cc 无限星河标志"><br><strong>Infistar.cc 无限星河</strong></td>
    <td>
      感谢 <a href="https://www.infistar.cc/register?aff=KBR9PG8Z&amp;ref_source=link">Infistar.cc 无限星河</a> 赞助 BeefTV！提供多模型 API 服务，适合 AI 图片、视频、短剧及多媒体创作工作流。<br>
      <strong>⚙ 一键接入：</strong>在 BeefTV「设置 → 模型与渠道 → 连接你的模型服务 → 合作伙伴」中直接选择 <strong>无限星河 AI</strong>，填写 API Key 即可使用内置的 38 款文本、图片与视频预置模型。<br>
      <strong>✨ 多模型选择：</strong>聚合 Claude、GPT、Gemini、DeepSeek 及多种图片、视频生成模型，满足剧本、分镜、素材和成片制作需求。<br>
      <strong>🏷 价格与服务：</strong>部分模型低至官方定价的 0.1 折，支持人民币结算及技术支持，具体模型和价格以平台页面为准。<br>
      <strong>🎁 BeefTV 专属福利：</strong>通过 <a href="https://www.infistar.cc/register?aff=KBR9PG8Z&amp;ref_source=link">专属推广链接注册</a> 可领取 5 元体验额度，领取条件以活动页面为准。
    </td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-compshare-transparent.png" width="96" alt="优云智算标志"><br><strong>优云智算</strong></td>
    <td><a href="https://www.compshare.cn/video-studio?ytag=GPU_YY_YX_git_BeefTV">优云智算</a>提供高性价比 H3 视频生成服务，涵盖文生视频、首尾帧及全能参考。支持最长 30s 视频、4K 画质，768P 仅 0.08 元/秒。支持 API 调用、企业高并发、自助开票。通过<a href="https://www.compshare.cn/video-studio?ytag=GPU_YY_YX_git_BeefTV">专属链接注册</a>，即可领取免费赠送额度。</td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-tencent-cloud.png" width="32" height="32" alt="腾讯云图标"><br><strong>腾讯云</strong></td>
    <td><a href="https://cloud.tencent.com/">腾讯云</a>提供云计算、人工智能与音视频服务，覆盖媒体存储、处理和分发等场景，服务开发者与企业的应用建设。感谢腾讯云为本项目提供的算力支持以及生态扶持。</td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-byteplus.png" width="32" height="32" alt="BytePlus 图标"><br><strong>BytePlus</strong></td>
    <td><a href="https://www.byteplus.com/en">BytePlus</a> 源自字节跳动的企业技术服务品牌，面向全球企业提供生成式 AI、云基础设施与音视频解决方案。感谢 BytePlus 海外孵化器对本项目的算力支持与生态扶持。</td>
  </tr>
  <tr>
    <td align="center" valign="middle"><img src="assets/readme/partner-pccooler.png" width="120" alt="超频三标志"><br><strong>超频三</strong></td>
    <td><a href="https://www.cpspccooler.cn/">超频三</a>是深耕高性能计算硬件与散热系统的上市公司，提供 AI 模组化整机、AI 工作站等产品。结合超频三的硬件研发能力与 BeefTV 的 AIGC 软件生态，双方将共同探索软硬件一体化的本地 AI 创作解决方案。</td>
  </tr>
</table>

## 产品演示

<div>
  <video src="https://github.com/user-attachments/assets/da4081e0-26bc-424e-b20c-124f92ce6538" controls preload="metadata" playsinline></video>
</div>

## 工作流

**把跑通的步骤，留给下一次创作。**

将素材、媒体处理与 AI 生成连接成一套可编辑流程。以**单人物替换工作流**为例：输入动作视频和人物参考图，先适配视频帧率，再交给 Seedance 2.0 Fast 生成替换结果。

![单人物替换工作流真实编辑界面：可替换的视频与图片输入、帧率适配、视频生成节点及模型参数](assets/readme/beeftv-character-workflow-editor.png)

<table>
  <tr><th width="50%">原片</th><th width="50%">人物替换完整版</th></tr>
  <tr>
    <td><video src="https://github.com/user-attachments/assets/1d8e5c42-d6be-40f5-be55-504b7381bf90" controls preload="metadata" playsinline></video></td>
    <td><video src="https://github.com/user-attachments/assets/cadf1e3b-e1fa-4a45-83a0-c8cdacc4d1b1" controls preload="metadata" playsinline></video></td>
  </tr>
</table>

[制作记录](docs/content/docs/overview/examples.mdx#工作流单人物替换)

- **把处理与生成串起来**：帧率适配在本地完成，视频与角色图分别作为生成参考。
- **保留可编辑的配置**：调整节点、连线、模型、提示词和输出参数，保存为模板版本。
- **换素材，复用编排**：重新绑定动作视频或人物图，沿用处理链路；根据新镜头调整约束与参数。

本地 2.0.1 中的模板版本 13、14 已有成功运行记录。上方完整版还包含逐镜修正、拼接与原声回填，这些步骤尚未全部封装进模板；不代表任意素材一键完成或逐帧保真。模型生成按所用渠道计费。

## BeefTV Agent

**通过聊天，把故事搭成可编辑的创作工程。**

> 「帮我做一个末日生存题材的爆款短剧。」

在本地案例 **《最后一瓶水》** 中，用户说明创作顺序并确认生成方案，Agent 自行搭建了 **25 个节点、48 条连线**：从剧本架构、8 镜分镜表，到角色、场景、镜头首帧、视频与中文旁白，过程和素材都留在画布上。

<table>
  <tr><th width="25%">角色设定 · 沈默</th><th width="25%">场景设定 · 水塔配给点</th><th width="25%">生成镜头一</th><th width="25%">生成镜头二</th></tr>
  <tr>
    <td><img src="assets/readme/beeftv-agent-drama-role-shenmo.webp" alt="Agent 生成的主角沈默设定图"></td>
    <td><img src="assets/readme/beeftv-agent-drama-scene-water-tower.webp" alt="Agent 生成的末日水塔配给点场景"></td>
    <td><video src="https://github.com/user-attachments/assets/0c0e1174-479d-4394-a4b2-7c64a3367e0a" controls preload="metadata" playsinline></video></td>
    <td><video src="https://github.com/user-attachments/assets/b304bdd1-5a3f-4e96-929b-46a9cbff29bf" controls preload="metadata" playsinline></video></td>
  </tr>
</table>

![BeefTV Agent 实际使用画面：角色与场景节点通过连线关联分镜和视频，右侧显示制作步骤与执行进度](assets/readme/beeftv-agent-drama-canvas.png)

- **先规划**：确定世界观、角色与分镜，写入镜头时长、画面、动作和声音要求。
- **再执行**：创建节点与参考连线，确认后调用模型，生成角色图、场景图、镜头和旁白。
- **可检查、可继续**：读取实际产物，核对设定图与分镜首帧，保留成功素材和失败状态，继续调整与编辑。
- **支持外部 Agent / MCP 接入**：在「设置 → 外部工具 (MCP)」（`⌘,` / `Ctrl+,`）一键把 Claude Code、Codex、Antigravity 接入本地画布，并装好官方画布技能包；Claude Desktop、Cursor 等客户端可生成连接配置接入。详见[外部 Agent 接入](docs/content/docs/backend/external-agents.mdx)。

## Skills

**把创作方法，变成随时可用的技能。**

为创作助手提供特定任务的方法、步骤与要求。浏览技能市场，查看使用条件与文件，再安装指定版本。

![BeefTV v2.8.1 技能市场：浏览官方与社区创作技能](assets/readme/beeftv-v281-skills.png)

| 官方技能 | 本次实际交付 |
| --- | --- |
| 双镜头文字分镜 | 咖啡短片：两镜各 4 秒，列出画面、声音与待确认项。 |
| 采访提纲 | 社区书店：三个开放问题、条件追问、补拍与授权清单。 |
| 素材清单整理 | 咖啡视频＋清晨照片：用途分类、授权记录与时长、声音缺口。 |

- **按需使用**：启用或停用已安装技能，管理自己的技能库。
- **保留版本**：查看更新，也可回退到已安装的历史版本。
- **按习惯改写**：复制为私人版本；作者可准备投稿，分别确认上传与公开送审。

文字技能无需配置多模态模型；涉及图片、视频或音频的技能，按其使用条件配置相应能力。

## 一个画布，完整创作链路

- **生成**：从提示词或参考素材生成文字、图片、视频与音频。
- **组织**：用节点和连线建立素材关系、创作上下文与生成流程。
- **加工**：继续裁切、标注、局部重绘、拆分、引用和组合结果。
- **迭代**：保留过程、复用素材，让一次生成变成可持续演进的工作流。

BeefTV 同时提供项目库、个人资产库、异步任务、模型渠道与创作工具。

## 为什么选择BeefTV

| High Performance | Lightweight | AI Native |
| --- | --- | --- |
| 面向复杂画布优化渲染、媒体预览与任务处理。 | 本地优先，一个桌面工作区即可开始，能力按需加载。 | Agent 推进创作，Skills 提供方法，工作流复用步骤。 |

## 源码可用，支持自定义与扩展

- 可以自由配置文本、图片、视频与音频模型渠道，不绑定单一 Provider。
- 项目、画布、素材与任务由统一工作区管理，数据可以本地保存和迁移。
- 桌面端基于 React、Go 与 Wails，模型协议和工作台能力可继续自定义或者扩展。

### 开发插件与技能

想给 BeefTV 加自定义模型渠道、画布节点、多轨时间线工具/导出格式（如字幕批处理、自定义剪辑工程导出），或者把创作流程沉淀成可复用的助手技能：

- **一键起步**：用自带命令行 `beeftv plugin init <name> --template timeline|canvas-node|provider` 生成插件骨架，再用 `beeftv plugin validate <dir>` 校验，在应用内「插件 → 安装 → 本地目录」实时加载调试。
- **插件文档与 SDK**：[五分钟开发第一个插件](docs/content/docs/plugins/plugin-development.mdx) · [插件挂点与宿主接口参考](docs/content/docs/plugins/plugin-reference.mdx) · [接入生成服务](docs/content/docs/plugins/plugin-generation.mdx) · [`@beeftv/plugin-sdk`](packages/plugin-sdk/README.md) · [时间线插件参考示例](plugin-packages/beeftv-plugin-timeline-subtitle-tools/README.md)。
- **创作技能（Skills）**：[技能编写与投稿指南](docs/content/docs/plugins/skills.mdx) · [完整文档目录](docs/index.md) · [插件市场目录仓库](https://github.com/Sunnyender-org/beeftv-plugins)。

## 开始使用

1. [下载桌面版](https://github.com/glanderness/BeefTV/releases/latest)，按[首次打开说明](QUICKSTART.md#下载与首次打开)进入本地工作区，无需注册。
2. 在「设置 → 模型与渠道」（`⌘,` / `Ctrl+,`）中连接 BeefTV 官方账号，或添加自己的模型渠道。
3. 新建画布，添加参考素材，向创作助手描述目标；也可从节点开始自由创作。

模型配置与源码构建见 [快速开始](QUICKSTART.md)，打包要求见[桌面发布文档](docs/desktop-release.md)。

## 商用授权和赞助

如需基于BeefTV进行商用或二次开发，请取得BeefTV团队官方授权，想了解具体商用授权方案，请扫描下方二维码添加我的企业微信，并备注 **“BeefTV 授权”**。

同时 BeefTV 目前已经开放了赞助渠道。如果你也想让自己的算力渠道或者产品通过 BeefTV 被更多人看见并用上，可以扫描下方的企业微信二维码，并备注“BeefTV 赞助”。

目前 BeefTV 已经取得了超过 2.5K stars、480 个 Fork，社群人数超过 2000 人，团队也已经与多家赞助企业达成了深度合作。

<p align="center">
  <img src="assets/readme/commercial-license-wecom.jpg" width="200" alt="BeefTV 商用授权和赞助联系企业微信二维码">
</p>

## 贡献与许可

欢迎提交 Issue 和 Pull Request。开发流程与测试要求见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

仓库采用分范围许可：自首次引入新许可的提交起，符合授权条件的新增原创内容适用 [`BeefTV Source Available License 1.0`](LICENSE)；已按 MIT 发布的历史内容继续适用同文件保留的 MIT 条款，上游和第三方材料保留各自许可。

新许可允许自部署、内部二开及使用 BeefTV 制作并销售作品；对其覆盖的软件进行商业转售、套壳销售、收费部署或定制交付，以及免费或收费向第三方提供托管功能，均需事先书面授权。独立教程、培训和一般技术咨询可收费，不能借此变相交付软件系统。

新限制不追溯适用于历史 MIT 内容，也不覆盖第三方独立许可的材料。这是一份源码可用许可，不能将整个仓库视为标准 MIT 或 OSI 定义的开源项目。具体场景及覆盖边界见[许可说明](docs/content/docs/overview/licensing.mdx)，上游来源与第三方归属见 [`NOTICE`](NOTICE)。

## 开源参考

BeefTV 的开发基于并参考了以下开源项目与技术：

- **[影策 Open AI Canvas](https://github.com/ddcat-ai/open-ai-canvas)**：面向 AI 影视与短剧创作的工作台。BeefTV 是基于该项目进行二次开发，画布节点编排、模型渠道接入、任务与素材管理及社区内置插件等基础能力来自该项目，并在此基础上持续改进优化为本地应用版本。再次感谢 [ddcat](https://github.com/ddcat-ai) 及所有 Open AI Canvas 贡献者对开源 AIGC 社区作出的贡献。
  
- **[basketikun 的 infinite-canvas](https://github.com/basketikun/infinite-canvas)**：将无限画布与 AI 图片创作结合的开源工作台。BeefTV 参考了其无限画布整体架构，并沿用了部分画布代码与技术能力，包括节点拖拽与缩放、连线、撤销重做、画布导入导出等。感谢 [basketikun](https://github.com/basketikun) 及所有贡献者。
  
- **[Pi（Pi Agent）](https://github.com/earendil-works/pi)**：轻量、可扩展的 Agent 框架，提供 Agent 执行循环、工具调用与会话管理等能力。BeefTV 内置 Agent 基于 Pi 构建，并围绕视频创作场景进行适配与扩展，接入画布操作、创作计划与技能管理等能力。感谢 Pi 的作者、[维护团队](https://github.com/earendil-works)及所有贡献者。

感谢以上项目作者、维护者及所有贡献者提供的基础与启发。BeefTV 在这些成果之上持续进行独立开发和深度优化；上游与第三方代码、版权声明及许可仍按各自条款保留，具体归属与许可范围见 [`NOTICE`](NOTICE)、[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 和 [`LICENSE`](LICENSE)。

## ⭐ Star History

<a href="https://www.star-history.com/?repos=glanderness%2FBeefTV&amp;type=date&amp;legend=bottom-right">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=glanderness/BeefTV&amp;type=date&amp;theme=dark&amp;legend=bottom-right" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=glanderness/BeefTV&amp;type=date&amp;legend=bottom-right" />
    <img alt="BeefTV GitHub Star History" src="https://api.star-history.com/chart?repos=glanderness/BeefTV&amp;type=date&amp;legend=bottom-right" />
  </picture>
</a>
