# Changelog

Changes to qisiTV and its inherited release history are documented in this file.

## Unreleased

## v2.10.0-web-beta.8

- 打开版本对比、时间线和字幕等工具时可取消等待。组件加载失败时保留画布，可手动重新加载或关闭提示继续编辑。
- 恢复桌面「图片工具 → 调整尺寸」入口，只使用实际读取到的宽高。损坏或缺失的原图会显示提示，不可提交。支持通过本机资源标识找回原图后放大。窄窗口中可随时查看输出尺寸并确认。
- 放大、裁切、标注、调色和宫格切分会为结果找空位，保留原有节点。新图在视野外时自动移入视野。切换选区后不会抢回焦点。
- 修复同步对比视频时在 Firefox 点「重播」偶尔停在首帧的问题。两边都回到片头后再一起播放，期间可暂停或拖动进度条。
- 生成计费、模型目录、本机引擎和 MCP 版本保持不变。

## v2.10.0-web-beta.7

- 网页读取 qisi API 模型时显示等待时间，最多等待 150 秒。点击「停止读取」保留草稿和原有模型，迟到的回复不再写入。
- 拉取全部渠道时，可单独停止一个 qisi API 渠道。限流时显示服务端建议的等待时间，不自动重试。
- 仅调整网页模型目录。视频生成、费用、本机引擎和 MCP 的版本与流程保持不变。

## v2.10.0-web-beta.6

- 选中两个视频节点后，点击「对比」可以同时播放、拖动、切换速度和单独试听。短片到片尾时停在最后一帧，长片继续播放。
- 版本列表复用已有封面。点击「同步对比视频」才加载两条片源，审片时可直接标星选定主版本。
- 补充旧版 Codex 市场升级超时的恢复步骤。备份后只为来源一致的市场启用稀疏检出，失败时保留原插件。
- 导入视频时，移除文件、取消或确认导入都会先停止弹窗预览，避免浏览器在关闭后反复读取失效地址。
- 本次仅更新网页，继续使用 v2.10.0-web-beta.5 可选引擎和 0.3.1 MCP。

## v2.10.0-web-beta.5

- 可选 Mac 引擎按本机日期统计外部 Agent 的每日预估费用，连同正在提交的超分和智能擦除一起核算。启用每日限额后，跨午夜的媒体询价需要重新确认。
- MCP 0.3.1 修复多客户端同时启动时偶发的连接失败，兼容 0.3.0 的本机服务。
- 网页提供的首次安装指令使用 Git 稀疏检出，减少下载量。已安装的 Codex 插件沿用原有市场配置。

- Agent 新建节点或导入素材时，没指定位置会优先找当前视野中的空位。手动指定的坐标和已有节点保持不变。
- 断开最后一条引用连线会同步移除对应的参考图和帧设置。连接的文字备注不会作为素材上传或改写本次明确给出的提示词。
- 修复网页配对后 Agent 读不到当前画布或选区、写入后画面不更新、刷新后连接丢失的问题。点击画布顶部的保存状态可直接断开。
- 同一份文档同时触发 Agent 保存和编辑器自动保存时只写入一次。导入参考图时按原始比例确定尺寸，减少连续操作遇到的版本冲突。
- 网页侧栏的「qisiTV MCP」直接打开连接页，「本机项目文件夹」集中管理草稿、目录和备份。使用基础画布无需安装程序。
- 客户端列表会记住上次的选择。复制安装、连接和试用指令都有结果提示。剪贴板不可用时，展开文本即可全选复制。
- 旧版 MCP 的连接链接仍可用。连接页移除地址中的配对码，先校验链接，再由本人确认。无效、重复或与当前连接冲突的请求不会自动接管画布。
- 修复深色模式下选中项难辨和侧栏同时高亮两个入口的问题。本次网页更新无需重装本机引擎。

## v2.10.0-web-beta.4

- 网页画布导入视频时先保存原件，节点进入可见区域后再生成封面。MP4 和 MOV 可按文件头和元数据定位时长、音轨与竖拍方向。
- 批量拖入或粘贴图片、视频、音频和剧本时，显示当前进度并为整批素材留出位置。从素材库混合插入时按实际尺寸排布。
- 同一批导入只需撤销一次。导入中的节点不能剪切，刷新前会触发浏览器的离开提醒。修复节点时间戳或外观回填占用撤销记录的问题。
- 模型测试在提交前显示数量和视频规格。测试通过后可手动设为默认，修改服务地址、密钥或模型配置会使原测试记录失效。
- 调整小屏画布工具栏与节点编辑面板位置，按本地日期分组生成记录。本次更新无需重新安装可选引擎。

## v2.10.0-web-beta.3

- 网页先确定当前工作区，再并行加载基础界面。重新打开项目时，浏览器可直接复用未变化的脚本和样式。媒体工具和本机引擎仍按需启用。
- 修复部分 WebKit 临时窗口无法导入图片和视频的问题。保存状态中提供备份提示，浏览器没有文件夹接口时隐藏不可用的选择按钮。
- 修复导入 ZIP 后未写入已授权项目文件夹、保存状态停在待确认的问题。导入中切换目录会停止写入，已完成的项目会保留。
- 修复上传失败后第一次点击「重新选择文件」只选中节点的问题。存储不足时提示先备份画布，避免误删浏览器草稿。
- 打开本机项目后，已下载图片的恢复逻辑随画布就绪。即使后续网络不稳，也能将已有图片放回原节点，避免再次提交生成。
- 沿用 v2.10.0-web-beta.1 本机引擎。已连接的用户无需重新安装。

## v2.10.0-web-beta.2

- 在网页画布、项目和生成历史里多选图片、视频和音频，一次保存为 ZIP。同名素材会自动编号，缺失或未成功保存的文件会给出提示。
- 任务中心先显示本机记录，再核对生成进度。减少重复查询，分块接收大文件，拒收不完整的结果。取回失败后可继续查原任务，无需重新提交。
- 改善大画布拖动体验，记住提示词框的尺寸。使用 Ctrl / ⌘ + X 剪切节点时，选区有锁定内容、未完成任务或剪贴板写入失败会保留原稿。
- 页面资源加载失败时提供重新加载入口，保留本机草稿。网页继续直接打开，按需连接本机引擎。本次网页更新沿用 v2.10.0-web-beta.1 引擎。

## v2.10.0-web-beta.1

- 新项目的多张画布按目录存放。可把整个网页项目库备份到新文件夹并在另一台电脑打开。音视频按需加载，下载原件后提示查看浏览器下载列表。
- 网页 MCP 增加 Antigravity 配置指引。超分批量提交遇到本机限流会先暂停，核对原任务并重新确认费用后再继续。

- 项目侧栏支持分组与画布排序，优化自定义图片比例、多图预览和字幕编辑。连接本机引擎后，视频可以自动拆镜并提取关键帧。
- 草图编辑保留旧版原稿。修复变速剪辑的工程导出与裁剪后的音频淡入淡出，导出工程前提示不支持的效果。
- 取回任务时区分查询暂停和生成失败，保留原任务以便继续取回。接入支持报价的 qisi API 视频服务时，提交前显示费用并确认。

## v2.8.5-web-beta.1

- 同步 BeefTV v2.8.5 和其后 22 个主线提交。时间线支持片段变速与转场，导演台支持选模画像和提单前提示词检查，工作流可以接续已取回的原任务。
- 网页支持本机项目目录和按需加载的视频导出，草图板采用 Canvas 2D。连接本机引擎后，可通过 Agent 使用参考主体卡、宫格拆图等工具。
- 修复浏览器项目归档、从回收站恢复本机项目、混合变速素材导出卡住，以及超分报价变化后仍显示原价的问题。外部 Agent 的收费生成与媒体处理共用每日限额。

## v2.6.2-web-beta.2

- 新版 LikeAI 测试服缺少 HTTPS 时，网页与本机引擎暂停向它发送密钥和素材。已有任务保留原编号，安全线路恢复后可在任务中心取回。qisi API 及旧版 HTTPS 渠道继续使用各自的账号与任务库。
- 切换项目根目录只打开所选目录；浏览器草稿可逐个保存。异常项目单独提示，健康项目仍可打开。
- 文件夹保留取回原任务所需的回执。重新打开项目后可查询原供应商编号；补取多图结果时保留已绑定的输出。
- 画布显示浏览器草稿的保存位置，模型设置返回时恢复原节点。修复空白画布按钮、配对失败提示和任务中心的无效重试。

## v2.6.2-web-beta.1

- 同步 BeefTV v2.6.2 及其后四个主分支提交。已配对的本机引擎提供按七个分类发现的 MCP 工具、创作技能、网页资料读取和画布视图控制。
- 画布切换后可继续接收 Agent 写入。分镜行增删参考素材时同步维护图片和视频节点的连线。
- 浏览器基础画布直接打开。本机引擎支持的处理和渲染操作按需启用，收费操作沿用项目的授权与报价流程。

## v2.6.0-web-beta.1

- 同步上游 v2.6.0 主分支，包括时间线入口、精确裁剪、字幕编辑、任务取回状态和画布增量保存。
- 网页保留本机文件夹、浏览器草稿、qisi API / LikeAI 和多客户端 MCP。原生 FFmpeg 合成和助手通过按需连接的本机引擎运行。
- 修复网页最近项目读取、Vidu 自定义比例与 LikeAI 超清误查凭据。网页任务列表可继续取回供应商已完成但尚未保存到本机的结果。时间线导出现在会显示保存结果；本机提交回执丢失或取回断线时，会提示到任务中心核对，避免重复渲染。
- 修复短视频替换片段补帧不足、拼接后末帧时长不准导致的交付失败，改进 Agent 对旧画布和新引用素材的处理。

## v2.2.5-web-beta.2

- 同步 BeefTV 主分支 `7205e22b` 的 26 个提交；上游最新正式版仍为 v2.2.5，本版为网页测试版。
- 加入图片节点历史对比、视频智能擦除与更细的生成失败提示，优化画布加载、视频预览和大型工作区模块。
- 适配重构后的浏览器保存、任务取回、插件导航和媒体下载；基础画布无需安装，素材仍可保存到用户授权的本机文件夹。
- 修复助手状态恢复导致网页自动显示引擎提示、引擎故障时缺少返回网页入口，以及插件在空缓存中无法显示受保护素材的问题。
- 修复 Windows 本机通道复用连接时误取消 Agent 请求的问题，避免正常画布操作被误报为项目目录冲突。

## v2.2.5-web-beta.1

- 合入 BeefTV v2.2.2 至 v2.2.5：可替换节点素材，改进视频截帧、音视频分离，以及多个参考素材的首尾帧选择。
- 更新长任务恢复、画布 Agent 说明和媒体预览。网页版仍可直接打开，本机工具按需连接。
- 修复 LikeAI 已明确返回失败时，旧节点仍显示正在取回的问题。重新提交需用户确认。

## v2.2.1-web-beta.3

- 修复网页画布取回图片时，图片已下载到本机、节点仍一直显示正在取回的问题。画布可从原任务恢复已保存的图片。
- 网页生成前保存失败时，节点与顶部保存状态显示具体原因。
- 网页会在上传前检查全部参考素材。单份超过 4 MB 时，可为该素材填写本次生成使用的 HTTPS 直链。

## v2.2.1-web-beta.2

- 更新模型服务中的 LikeAI 测试服地址为 `http://119.91.105.101:18282/api`。网页使用同源转发，本机引擎可直接访问该地址。模型目录、素材上传和任务查询使用各自连接的地址，旧连接与已有任务继续使用原服务。

## v2.2.1-web-beta.1

- 合入 BeefTV v2.2.1。画布新增拖动复制节点、多选下载、项目脚本导入、文件夹预览，并更新视频参考帧操作、生成失败与任务恢复。
- 创作助手、插件与本机媒体工具通过可选引擎使用；网页画布独立打开并支持本机项目目录。

## v2.1.2-web-beta.2

- 网页默认直接进入画布，不再把本机引擎安装或连接作为使用前提。新建、图片导入、文本、连线和下载可直接使用。
- 未选择文件夹时显示“浏览器草稿”；授权文件夹后才显示真实项目保存状态。已迁移给引擎的项目仍禁止浏览器写入，断线不会切换为另一套写入者。
- 恢复网页 qisi API / LikeAI 模型目录、参考素材上传、生成任务与结果保存；取回任务只查询原回执，不重复提交生成。
- 创作助手、工作流和原生能力在用户主动使用时提示连接引擎；基础画布不请求本机服务、不预先加载媒体处理组件。
- 本次仅更新网页；继续使用已发布的 v2.1.2-web-beta.1 引擎，已有用户无需为本次网页修复重新下载引擎。

## v2.1.2-web-beta.1

- 合并上游 v2.1.2 及其后至 `9c901178` 的修复，保留网页、本机引擎、真实项目目录、qisi API / LikeAI 独立配置与 qisiTV 品牌。
- 更新画布任务状态、外部 Agent 操作记录与撤销、分镜和创作助手；合入视频兼容播放、首尾帧、素材导出及生成失败详情修复。
- 协议插件升级至 v3，沿用服务端能力目录，保留已有模型配置和旧协议兼容。
- 修复图像转换节点在冷缓存下预览空白和下载失败，以及音视频分离后原节点被删除或替换仍写回的问题。
- 修复绘图目录恢复版本丢失、已删除项目文件夹移走后阻塞其他项目保存，以及本机 MCP 将主程序别名误识别为 CLI 的问题。
- 修复原生剪辑短素材补帧时下一片段偏移一帧的问题，覆盖 24/30/60 fps；修复旧 JavaScript 引擎下错误详情中的凭据脱敏遗漏。
- 旧引擎连接新版网页时先提示更新，避免进入画布后才遇到不兼容接口。
- 新版引擎与网页需配套更新。本次回归使用本地素材和模拟模型响应，不代表付费生成或所有平台安装包已验收。

## v2.0.3-web-beta.2

qisiTV 本机验收版。

- 完整合并 BeefTV v2.0.3，适配为网页操作与独立本机引擎：创作助手、技能、工作流、导演台、剪辑导出、深度组件、任务中心、插件和原生 MCP 共用本机工作区。
- 每画布真实项目目录采用 v2 清单，保存媒体文件和摘要；旧浏览器项目显式校验迁移，保留原清单及任务回执。目录被外部修改时拒绝覆盖，只有实际文件写入完成才显示已保存。
- 保留 qisi API、官方 LikeAI 和多 Agent 接入顺序；助手文本模型单独配置。LikeAI 图片/视频超清使用真实独立模型，Topaz 由用户显式连接其算力服务。
- 修复网页到本机的 HTTP/1.1 文件上传、带授权素材预览与下载、技能文件读取，以及本地图像转换只写浏览器缓存的问题。
- macOS Apple Silicon 引擎包包含 Node 24、助手宿主、协议插件和 FFmpeg/ffprobe，最低 macOS 13.5；提供本机存储维护入口及离线迁移。引擎独立于 Codex 运行。
- 本版已于 2026-10-24 发布到 cheeser.link。付费供应商未进行实际扣费验收；其他系统安装包、Apple 公证及自动更新仍须分别交付。完整工作区备份需要项目根和引擎目录两者。

## v1.5.17 (qisiTV)

- 选择适配上游 v2.0.3 的视频与素材引用修复；本次不是上游 2.0 全量升级，来源及许可见 `docs/upstream-sync-20261024.md`。
- 新插入的素材引用绑定原素材，调整连线后保持指向；普通数字不再误转成引用，生成前校验素材表及角色参考关系。
- 视频提示词按模型与接口校验长度，保留已保存的自定义上限，不截断内容；qisi API 与 LikeAI 继续使用各自配置。
- 视频失败先恢复原任务，避免使用后来修改的画布暗中重新提交。网站恢复原结果不重复发起收费生成；需要新生成时明确提示参数与费用边界。
- 修复重试期间重复点击、切换项目及取消等待后取回原视频的状态处理。MCP 0.3.0 保持兼容，无需重新安装。

## v1.5.16 (qisiTV)

- 检查上游至 `d33ff1b7`（v2.0.1 发布之后），选择适配仍按 MIT 发布的画布修复；未整体升级至上游 2.0，未纳入新许可证覆盖的新增代码。来源与边界见 `docs/upstream-sync-20261022.md`。
- 修复缺少会话或连线数组的历史画布保存报错，并补齐后续生成结果写回的回归。
- 修复不支持 `Array.toSorted` 的浏览器在节点搜索和导演台关键帧操作时崩溃；排序保持原数组不变。
- 素材引用菜单、提示词引用和连接素材栏显示源素材名称，模型请求继续使用原引用编号；视频分辨率按数值升序排列，保留当前值及服务商特殊枚举。
- 单个引用预览读取缓慢不再阻塞其他缩略图；更换同一素材的预览、重新打开面板与切换项目时正确刷新。
- 修复复制标签页后重新配对或取消重连误撤销原标签页 MCP 授权的问题。沿用 MCP 0.3.0，无需重新安装本机程序。

## v1.5.15 (qisiTV)

- MCP 0.3.0 返回可点击的连接链接，网页自动填入一次性配对码；选择项目文件夹后点「确认连接」，手动输入作为备用。
- 同一标签页刷新或短暂断线，在原最长十二小时授权内自动恢复。显式断开会取消授权；授权过期或本机服务重启后重新配对。
- 连接恢复不续期、不抢占其他在线标签页、不重放断线前的操作；目录访问与收费生成仍需各自授权。保留全部 Agent 入口，WorkBuddy 紧跟 Codex。

## v1.5.14 (qisiTV)

- 修复网页画布和资产页点击下载没有浏览器下载反馈的问题：单个媒体正常发起浏览器下载，并显示准备、已发起或失败提示。
- 优先通过存储键读取原文件，支持临时预览链接已失效、只有存储键的图片、视频和音频；空节点明确提示。项目自动保存和画布备份导出仍沿用项目目录。

## v1.5.13 (qisiTV)

- 修复 Vidu 等未配置 1K/2K/4K 预设的图片模型点击自定义比例“应用”无反应的问题；点击和回车均可应用比例，也可将像素尺寸换算为比例。
- 修改比例时保留模型独立的质量选项（如 2160p），不额外开放模型未声明的分辨率档位；非法比例仍显示校验提示。

## v1.5.12 (qisiTV)

- 选择适配上游截至 v1.7.21 的画布修复，继续使用本机项目文件夹、外部 MCP 和独立的 qisi API / LikeAI 配置。
- 补齐单个画布、批量画布和文件夹删除确认；操作期间避免重复提交，失败在弹窗中显示并支持重试。
- 图片缩小后仍能点击重新加载按钮，加载失败提示适配明暗主题。
- 为模型目录建立索引，减少大模型列表中反复遍历渠道与模型配置的开销。
- 音视频分离先检查音轨，无声视频给出明确提示；两个结果写入本机项目成功后才报告完成，切换画布后停止追加迟到结果。
- 修复网站媒体工具保存结果时误请求桌面后端的问题，目录写入保持权威，浏览器缓存不阻塞落盘确认。
- 本次不是上游 v1.7.21 全量合并；未引入内置 Agent、钱包、新服务商或桌面更新器。

## v1.5.11 (qisiTV)

- 选择适配上游截至 v1.7.15 的画布修复，保留本机项目文件夹、外部 MCP、qisiTV 品牌及独立的 qisi API / LikeAI 配置。
- 修复素材引用菜单切换分类时关闭、点击穿透、键盘选择和删除引用后的焦点问题。
- 防止在画布控件上按退格键退出页面；Agent 删除节点时不再因编辑器时间戳差异误报冲突，真正的内容冲突仍会保护本地修改。
- 兼容旧视频的音频开关数据，避免预览崩溃；长视频任务显示已用时间与等待提示。
- 图片加载失败可重试，远程资源可绕过损坏缓存重新下载；修复连续滚轮缩放时的倍率跳变。
- 离开画布或切到后台时及时保存待落盘修改，优先写本机文件夹；未编辑时不反复创建新版本。
- 本次为选择性适配，不是上游 v1.7.15 全量合并；未引入上游内置 Agent、账户、桌面更新器和服务端转码体系。

## v1.5.10 (qisiTV)

- Selectively adapted upstream media-copy persistence, backup import, project toolbar layout, live task details, and original-result recovery improvements for the browser workspace.
- Imported backups create independent project/media copies and report success only after writing to the authorized project folder. Partial failures keep completed imports and report the remaining work.
- Task details refresh while work is running. Result recovery reuses the original LikeAI task, checks the current canvas and node, and never submits another paid generation.
- Keep the local-folder browser workspace, LikeAI configuration, branding, and external MCP clients, including WorkBuddy immediately after Codex. This is a qisiTV release based on v1.5.9 with selected later patches; it is not a full upstream v1.6.23 merge.
- Integrate the separately developed qisi API channel with its own Key and task transport, preserving existing direct LikeAI keys and selected models.

## qisiTV initial customization

- Merged upstream v1.5.9 while preserving qisiTV branding, LikeAI, and local Agent integration; Cloudflare publishing is optional and requires the fork's own release configuration.
- Renamed the product, icons, local Agent tools, packages, and runtime identifiers to qisiTV while preserving existing local data and upstream attribution.
- Added LikeAI model support and a shared MCP / CLI interface for external local Agents.
- Prepared the first audited public source snapshot.
- Added reproducible local builds, automated quality checks, and multi-architecture container publishing.
- Standardized the upstream public artifacts, runtime identifiers, documentation, and repository links.

## 上游继承的版本记录

以下为 BeefTV 上游记录；其钱包、发行渠道和品牌不代表 qisiTV 的产品配置。

## v2.2.1

- 新增「银盛云枢壹算」内置渠道插件：在插件或模型服务里填入 API Key，即可一键添加 32 款文本、图片和视频模型，本地参考图、参考视频与音频会自动上传；按官方文档补齐各模型的画面比例、分辨率、时长、生成数量和结果读取规则。
- 插件页面与账户设置改版：统一「插件」页面与技能、资产页的卡片布局，精选推荐优先使用本地缓存秒开并在后台刷新；左侧栏底部整合「登录 BeefTV」账户入口与「联系我们」，在账户设置里集中管理账号与余额、通用设置、模型和内置插件（在线充值目前仅展示预览，标明「暂未开放」）。
- 画布与技能交互优化：点击画布文件夹可打开全屏网格预览层，支持点空白处收回和一键解散；「自动运行技能脚本」开关移至技能页顶栏；模型服务新增带 `/v1beta/openai` 路径的 Gemini 兼容接口，直接显示实际请求地址（已写版本前缀时不再重复补 `/v1`），文本模型可按接口格式逐个测试连通性；DeepSeek Harness 插件在完全权限下可直接执行付费生成，其他权限模式的确认卡会写明模型、数量和预计费用。
- 生成报错与重试体验修复：请求在提交阶段就被模型服务拒绝（如参数不支持、参考图不符合要求、余额不足）时直接判为失败，修改提示词、参数或素材后可立即在原节点重新生成，不再误判为「继续取回」或锁住发送按钮；直接展示服务端返回的中文具体原因（含具体第几张参考素材），点击「查看诊断」也能看到失败记录；修复分镜批量排队偶发卡住、顶栏冲突提示被遮挡、外部 Agent 生成失败未写回节点、工作区恢复后项目素材与视频能力丢失，以及固定带声音的视频模型误传静音参数的问题。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.2.0

- 升级须知：升级后官方算力需要重新连接一次。重连后旧的官方服务会自动去掉，老画布不用重新选模型。
- 升级须知：不再自动读取其他工具装在 `~/.agents/skills` 的技能。之前自动出现在「我的技能」里的这些技能会被移除，需要的话用「导入文件」重新添加，电脑上的原文件不会删除。
- 创作助手：改善连续对话的缓存复用，支持缓存的模型有机会回复更快、费用更低；只做你要求的事，守住你定的数量；分镜草稿可以按技能命名；改完画布后会列出连带改动的节点和字段。
- 视频生成：关闭声音、画面比例真正生效，竖屏不会再变成横屏；助手可以设置分辨率。
- 外部 Agent 一键接入：在设置里一键把 Claude Code 或 Codex 接入 BeefTV，并装好画布使用技能，随时可以断开。
- 模型服务：「更多服务商」新增 18 项连接预设，包括 DeepSeek、Kimi、智谱、硅基流动、OpenRouter 等服务商，以及 LiteLLM、vLLM 等本机服务，选好后自动填入名称和地址；「请求协议」改叫「接口格式」，选好后折成一行；插件中心只放插件；修复智谱图片和视频的请求地址。
- 文本生成只按选好的接口格式请求一次，报错说的是真实原因；已停用的接口不再出现在选择里。
- 技能：市场投稿规则和本机一致，支持带脚本的技能，可以从 GitHub 安装、免审核发布；助手经你确认后运行技能脚本，也可以设为自动运行，时限默认 5 分钟、最长 30 分钟。
- 画布与配音：音频节点支持 Seed-Audio 1.0 调节音高和音量，新增 Uranus 预设音色；音频全能参考可以不选音色；多选节点后可一键收进文件夹；改善画布缩小时的节点标题显示；拖动和缩放画布更流畅。
- 完善 gpt-image-2.6、gpt-image-2.6-flare、gpt-image-2.6-sunburst 的图片质量选项；助手可以新建画布。
- 稳定性修复：修复连接部分模型服务时，创作助手无法正常对话的问题；图片任务提交后遇到临时网络错误会继续查询原任务，不会误报失败，连续失败时显示真实原因；参考素材无法读取时提示具体原因；粘贴时不再贴错内容，点过画布上的按钮后也能直接粘贴；丢失的图片恢复显示错误提示，单张图片读不到时素材库不会整个变空；时间线预览在视频准备中时如实显示；重试生成不再覆盖别处的修改；Windows 启动时窗口不会超出屏幕；修复工作流编辑弹窗高度塌缩，以及部分自带 Key 的服务被错误交给官方算力处理的问题。
- 加强助手和外部工具连接凭据的文件保护：在支持文件权限的磁盘上，其他普通用户不能读取；Windows 上不再继承数据目录的权限。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.6

- RunningHub 和 ComfyUI 改为市场插件：在插件市场安装后，RunningHub 的工作流和 AI 应用、ComfyUI 里保存的工作流都能当模型用，图片、视频、音频都能生成。内置的 RunningHub 设置页、字段映射编辑器和测试台已移除，之前保存的 Key 和工作流不会自动带过来，升级后需要安装插件并重新填写。
- 插件更好写、更好管：清单只留一种写法，生成服务可以用 JS 实现，插件能自己列出模型；插件中心会提示新版本，精选插件自动更新，手动更新和安装一样要确认。
- 技能规则放开：去掉大小和文件数限制，其他工具装到 `~/.agents/skills` 的技能会自动进入「我的技能」，可在技能页关闭。
- 插件和技能文档重写：从五分钟上手开始，补上清单参考、生成服务和技能页。
- 画布创作更顺手：智能分镜表可以手动新建，`Alt/Option` 拖动复制节点，框选后批量下载素材；点击缩略图在光标处插入 `@图片N`，支持点选或快捷键连线引用；新增提示词预设，可直接导入 `.docx`、`.txt`、`.md` 剧本。
- 资产库与导出：画布生成的中间结果归入生成历史，不再混进个人资产库；资产库支持上传 MP3 等音频，详情页可复制生成提示词；时间线导出减少重复编码，修复分镜视频合并后尾帧定格。
- 稳定性修复：修复画布容量检查可能卡死、长任务租约续期和 Windows 更新回滚问题，以及失败卡片按钮、提示词清空后面板消失、重试误报冲突等问题。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.5

- 侧边栏「插件」入口与命令面板直达：主界面左侧导航栏（技能下方）及 `⌘K` 命令面板新增「插件」入口，点击即可打开插件中心管理已装插件或浏览插件市场；官方与示例插件包已同步发布至 npm 官方源与国内镜像。
- 模型服务新增 `LL2 (DMC)` 快捷连接：在「连接你的模型服务」弹窗左侧服务商列表中选择 `LL2 (DMC)`，自动填入连接名称、服务地址并预选 9 款常用文本、视频生成与视频超分模型及对应协议，粘贴 API Key 后可「一键保存并启用」，也可进入第二步按需勾选模型。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.4

- 插件市场随包上线与角色替换插件：桌面安装包内置插件市场与 LL2 自定义渠道视频协议插件，支持国内镜像加速浏览、查看说明与一键在线安装；插件市场精选新增「角色替换（Character Replacement）」插件，支持两阶段视频角色替换工作台与时间线拼接。
- 视频节点参考模式与缩略图角色交互：连接参考图或视频时，提示词栏顶部提供「首尾帧 / 全能参考」分段切换；首尾帧模式下参考图缩略图直接展示「首帧 / 尾帧」角标与双图一键互换按钮，全能参考模式下缩略图提供「首帧」提示词快捷按钮；断开参考图连线时自动清理残留帧设置。
- BeefTV 官方算力预计费用显示：刷新模型目录时自动同步公开价格表，内置助手确认卡、普通生成提案与分镜批量生成确认框统一显示逐项预计费用与合计（支持按张、按秒、按 Token 折算及先扣后结说明，自带 Key 渠道按实际渠道计费）；修复部分图片模型未出现在助手模型列表的问题。
- 生成稳定性、报错脱敏与界面优化：修复媒体上传探测偶发中断未重试、报错中的网页链接被误截断，以及旧版系统 WebView 下报错信息残留密钥的问题；技能市场滚动时固定顶部分类栏并在单页时隐藏翻页按钮。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.3

- 插件市场与扩展生态首版上线：内置官方插件市场（支持精选推荐浏览与 npm 插件搜索），支持从市场一键安装、从本地目录或压缩包导入插件；开放画布自定义节点、添加节点菜单、独立页面与内置助手工具扩展，启用或停用插件即时生效无需重启。
- 大画布容量上限与保存性能：设置页支持自定义单画布容量上限（最高可调至 512 MB），本地项目封面改存浏览器 IndexedDB 以减轻单画布体积；数据库启用参数化查询，解决百兆级大画布保存时慢日志转义耗时过长与轮询误报版本冲突的问题。
- 生成体验与错误提示优化：Seedream 图片生成默认关闭水印；生成失败卡片直接展示脱敏后的上游具体报错原因，不再只显示笼统的生成失败；清理视频参考模式切换后的残留首尾帧角色，收敛 Seedance 2.0 fast/mini 实际支持的分辨率选项；修复桌面端自动更新期间画布保存锁死问题。
- 网络兼容与历史体积优化：恢复本地部署与 TUN/Fake-IP 代理兼容策略，默认放开媒体 URL 的 IP 网段限制并跳过非视频任务的参考素材预上传；优化媒体概览预览图体积并自动裁剪已消费的历史工具图片，降低长会话请求开销。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.2

- 画布视频预览、取帧与参考素材上传：浏览器解码失败的视频在播放与自动首帧生成时均支持按需转码 H.264（yuv420p）兼容副本，修复提取首尾帧黑屏与视频节点一直无预览图的问题；延长本地文件上传确认等待并忽略已取消请求，消除大视频入库与切换画布时的误报；本地媒体文件缺失时返回明确 404 且不写入缓存头。
- 项目与画布备份导出：项目列表卡片、文件夹菜单、画布顶栏菜单与保存状态弹窗新增「导出项目」「导出当前画布」「导出文件夹」入口；支持自动跳过已丢失或损坏的历史素材与画板并在备份清单中记录，确保有效画布与素材完整打包并可导入恢复。
- Seedance 2.5 与生成任务体验：补齐 Seedance 2.5 样片转高清成片、输出尾帧开关、视频二创模型选择与图片反推提示词入口；识别渠道分组排除等权限错误码并保留上游非 2xx 响应详情，避免误报为通用网络错误；修复生成完成绑定后节点残留运行态与配置脱敏恢复问题。
- 内置助手与分镜工作流：统一镜头提示词草稿、分镜表联动同步与仅建分镜模式；支持生成单三档审批模式与后台一次建单，生成完成后自动唤醒助手审片；进一步精简助手系统提示词与工具定义，免除重复重读画布；默认挂载漫剧创作三技能。
- 跨端协同与画布性能：顶栏显示外部改动来源与摘要，支持定位改动节点与一键撤销；修复本地过期画布缓存覆盖新版本的问题；降低视频提示词面板与缩放手势期间的渲染开销；支持 BytePlus 亚太控制面及音视频参考素材上传。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.1

- 视频与图片生成新能力：Seedance 2.5 支持先生成 480P 样片预览构图与动作，满意后一键从样片转高清成片；画布新增视频延长、视频局部重绘、反推提示词、输出尾帧，以及图片连续组图生成。
- 内置助手更快更省额度：重构系统指令与技能目录前缀，将画布动态摘要与计划移至请求末尾，多轮对话与工具调用的提示词缓存命中率大幅提升；内置「lucky加一」漫剧创作三技能（剧本拆解、角色设定、分镜提示词），并修复跨通道流式响应的稳定性。
- 打开画布与后台同步更稳：打开画布时已有成品的图片和视频节点保持原有尺寸与位置，不再被默认最小尺寸放大挪位；未匹配节点的后台任务在画布未改动前不再每 5 秒重复尝试绑定，删除画布后自动跳过并在恢复画布后续接，显著降低后台耗电与日志刷新。
- 外部 Agent（MCP）体验升级：默认只暴露常用业务操作，底层操作收敛为查询列表与执行调用两个统一入口，大幅减少外部工具上下文占用；看图工具直接返回图片内容供外部 Agent 审片。
- 渠道与协议兼容性：识别视频云端转存等待状态并自动跟随对象存储重定向；Seedream 4.5 支持选择输出图片格式；移除 Agnes 2.5、MiniMax H3 与客户端提示词长度硬编码拦截，修复自定义渠道能力判断与可灵（Kling）官方接口鉴权。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.1.0

- 桌面自动更新更快更稳：支持增量更新包（`.delta.zip`）与二进制差分补丁，未变动的运行时与插件直接本机校验复用，常规升级下载体积大幅缩小；增量不可用或校验不符时自动回退完整包。
- 国内更新下载优先连接国内源（CNB），并与 Cloudflare R2 双源互备：遇到连接超时或低速时自动切换另一源并从已下载字节继续续传，最终统一校验文件哈希与 Ed25519 签名。
- 生成参数与参考素材统一由服务端校验：使用自定义渠道（BYOK）或服务端未下发能力声明的模型时，不再在客户端提前拦下请求、隐藏参数控件、置灰模型或自动删减已挂载的参考素材。
- 修复画布节点发送按钮偶发卡在加载状态点不动的问题：待取回或报错节点不再误判为生成中，底部直接显示「继续取回」「重新检查状态」等恢复入口；因本地节点状态无法直接重发时，在输入框上方持久提示具体原因。
- 技能与设置界面：导入技能优先展示中文标题并规范截断超长名称与简介；修复设置页密码输入框出现双层边框、高度不一致的问题。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.0.6

- 生成结果取回更稳：用 BeefTV 账号生成的图片、视频，结果先保存在云端再直接下载，大尺寸 Seedream 图片和视频不再因下载中断取不回；参考图直接上传到云端，不再经过接口转发。
- 生成中途退出、刷新或断网后，重新打开画布会接着原任务取回结果，不重新提交，也不重复扣费；视频和 AI 超分也能在后台继续取回已经生成的结果。
- 失败节点按服务端给出的结论显示：原任务确定失败时可以直接重新生成，不再一直停在「继续取回」；用 BeefTV 账号提交后若查不到原记录，点击「继续取回」会用原编号补交一次（不重复扣费），原任务还在执行时会自动放回画布，超过保留期仍无法确认则解锁节点。
- 视频模型的时长、分辨率等选项跟随线上模型目录，新模型上线后刷新模型列表即可使用。
- 参考图片支持 TIFF、AVIF、HEIC；扩展名是 .png、实际是 AVIF 或 HEIC 的图片会自动转成 PNG；格式不支持时提示是第几张参考图。
- 自定义模型：开启「减少动态效果」时也能正常选择模型类型；已添加的模型可以在列表里直接改类型；保存时缺少请求协议，会自动打开这个模型的协议设置；同一渠道新加的同类视频模型沿用已选的协议。
- 局部重绘在浅色主题下文字和按钮清楚可读。
- 剪辑时间线：把第一段拖过下一段的中间会交换顺序，只拖一点仍由后面的片段让位。
- 深度动作捕捉的结果视频补到 30 帧，Windows 上也生效。
- 在线更新解压更快，Windows 上文件很多时不再超时。
- 自带 Key 的 Seedream、Gemini、即梦、OpenAI Images 和 Grok 图片渠道改由官方协议插件执行；插件停用时会在生成前提示。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.0.5

- 内置助手支持查看模型返回的可读思考，默认折叠，与工具进度和回复正文分开；复制回复仍只复制正文。正文继续随模型返回逐段显示。
- 新用户首次连接后，内置助手默认使用 DeepSeek V4.1 Flash；已经选过模型的用户保持原选择，刷新目录、重新授权和换账号都不会自动改掉。
- 改善 Mac 画布平移与缩放的流畅度，减少手势期间的模糊效果、连线装饰、整页重绘和节点反复挂载；修复恢复保存视角后平移时部分节点漏画的问题。
- 剪辑时间线的首个片段可以拖动并让同轨片段让位；单个素材载入失败时点名提示，其他片段继续预览。
- Seedream 图片尺寸按具体型号校验，修正国内 Pro、Flash 型号识别；不支持的尺寸会在生成前给出可操作的提示。
- 部分失败图片任务可在后台继续取回已有结果并保存回画布。本次改动限于图片恢复，不包含完整的视频、超分自动恢复流程。
- 手动添加模型时，需要明确选择图片、视频或文本等类型，不再默认选中文本；添加下一个模型时重新选择，避免沿用错误类型。
- Topaz 超分说明改为本次先扣费用上限、账单核对完成后按实际用量结算，不再把预扣总额显示成单价。
- 模型服务设置按协议写清所需凭证，混用不同凭证时提示拆成独立连接；读不到模型列表时，可以手填模型 ID 继续配置。
- 修正即梦官方视频的成功判断与请求参数，以及 Runway、Luma、Grok 视频结果的取回；参考素材按所选模型的能力检查。
- 有待取回视频时，也能正常安装兼容的协议修复；Luma 和 Runway 的旧任务继续使用原任务编号取回结果，无需重新生成。
- 更新已停止提供视频服务的官方连接预设；仍被现有连接或未完成任务使用的协议定义会保留。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。模型没有返回可读思考时，不会凭空显示思考内容；流式显示速度仍取决于模型返回速度。

## v2.0.4

- 大画布（几十到几百个节点）缩放和平移改为远景缩略图渲染：远景下所有节点仍然可见，放大后自动回到完整卡片，明显减少卡顿和闪烁。
- 拖动节点只更新相关连线，减少整页重绘；助手发起操作前先等画布保存完成，遇到版本冲突会暂停这一批写入并重新读取，避免重放过期操作。
- 生成结果已经保存、画布却还停在加载或报错状态时，改为显示已保存的结果；生成前检查失败的原因持续显示在生成面板，下次准备时再清除。
- 参考素材上限改为按类型分别限制：图片、视频、音频各自按模型能力配置限量，不再用一个合计数字挡住后面的添加；超限提示直接显示在参考内容面板，并写清是哪一类、当前数量和上限。
- 参考音频与输出时长按官方文档核对：Seedance 参考音频单段最短 2 秒、输出时长最短 4 秒；被拦下时会写清哪一项、现在多少、要改成多少。
- 第三方图片渠道的响应格式（response_format）可以选择 b64_json 或 url，前端直连、后端内置请求和官方 OpenAI Images 插件三条路径都会按配置发送。
- 画布外观新增「滚轮操作」，可固定为缩放或平移，不再只靠设备步长猜测（默认仍是自动）；提示词里手写的角色名和素材标题保留原文，「一键引用」与 @ 只把素材引用追加在后面。
- 生成不再替换节点已有的名称：从文本节点发起生成时，你自己起的名字保持不变，只有节点还是默认名时才按提示词命名。
- 新建节点按记住的参数选择同名模型组里的兼容型号，图片和视频节点的上次参数继续记忆；修复新建个人素材分类后的显示与选中，以及 COS/OSS 端点重复拼接存储桶的问题。
- 创作助手可以读取只保存了资源地址的图片节点；静态图片按原始像素发送，长图和小字不再被压缩丢失，并可按原始像素查看局部细节。
- 修复上游已明确拒绝图片输入时画布显示「提交结果不确定」并挡住修改后重试的问题；桌面端恢复本地超时策略；外部 MCP/CLI 的生成提交不再要求内置助手的确认回合。
- 创作助手的付费提交必须持有确认卡片写入的有限授权，后续模型调用不能把未确认的方案提升为授权；确认卡片显示视频镜头与费用估算，未报价的图片和配音明确另行计费。
- Windows 下调用 FFmpeg/ffprobe 不再弹出控制台窗口。

注意：影音模型仍可能漏报剪点或写错同音词，字幕与画面需结合原片核对；助手成片的角标排版和局部文字修改仍需人工检查。「上游已生成、画布拉不到成片」的自动取回改动仍在复查，不在本版。

## v2.0.3

- 视频提示词改为按所选模型与接口校验长度，移除通用 8000 字符默认拦截，不自动截断提示词。
- 新插入的参考素材引用跟随具体素材，调整连线后仍对应原图；改善 Seedance 全能参考中的人物与素材对应关系。
- 修复素材栏引用按钮点击无效的问题；素材表与实际引用矛盾时，在生成前提示。
- 失败视频重试使用原任务保存的提示词、素材和参数；如需使用后来修改的内容，请从节点的生成入口新建请求。进行中或已完成的任务继续取回已有结果。
- 延长超分报价、创建和恢复请求的等待时间，改善网络超时和源文件不可用时的提示。

注意：旧提示词中的手写编号保持原顺序；已有自定义字数上限仍然生效，可在模型设置中恢复默认限制。人物服装、发型等生成细节仍可能不稳定。

## v2.0.2

- 支持已配置 Seedream 渠道的图层拆分和关联组图，生成结果分别保存到画布。
- 修复助手生成多图后无法检查结果的问题；整片制作暂不支持图层拆分或组图，会在生成前提示。
- 改善创作助手的任务恢复、停止与进度显示，修复读取当前画布和选择审片素材的问题。
- 参考图上传遇到临时故障时有限重试，中断后继续原上传记录。
- 修复部分外接视频渠道的多图请求，以及临时 DNS 错误导致的任务查询中断。
- 助手宽表格可在侧栏内横向滚动。
- 修复 Windows 已运行 BeefTV 时再次打开技能安装链接失败的问题；链接仍只打开指定版本的安装确认页。

已知限制：影音模型仍可能漏报剪点或写错同音词，字幕与画面需结合原片核对；助手成片的角标排版和局部文字修改仍需人工检查。

## v2.0.1

- 新增可复用的画布工作流，可编辑模板、绑定输入、选择多图结果并执行媒体处理；内置账号支持 Topaz 图片和视频超分。
- 修复任务恢复时的画布更新丢失、多图生成数量匹配和工作流取消后的任务核对，保留已生成结果与后续编辑。
- 诊断包补充跨启动记录、助手执行和素材检查，支持通过 CLI 离线分析；修复助手退出时的授权错误及跨域请求问题。
- 技能市场支持固定版本安装、文件查看、启停、回退和私人改写；作者可在客户端继续草稿，分别确认私有上传和公开送审。
- 技能链接打开指定版本的安装确认页，并显示审核摘要；文字技能无需配置多模态模型。
- 新版安装包和自动更新改用 Cloudflare R2 下载源，旧客户端保留更新入口，继续校验签名和完整文件。

已知限制：影音模型仍可能漏报剪点或写错同音词，字幕与画面需结合原片核对；助手成片的角标排版和仅修改片尾文字仍需人工检查。

## v2.0.0

- 内置助手可准备分镜、整理参考素材和生成方案，在确认后继续检查结果、剪辑和导出成片及可编辑工程。
- 新增默认多模态模型选择，用于影音审查；未配置时仍可使用其他创作工具，并明确提示无法完成的媒体检查。
- 增加参考素材读取、独立影音检查与局部修改工具，保存检查记录，便于核对结果和继续编辑。
- 技能市场支持浏览和安装固定版本；可通过网页、CLI 或外部助手准备投稿，上传和公开送审分别确认。
- 大参考素材支持分片上传和中断后继续，上传、下载、校验和保存分别显示进度。
- 修复生成结果回到画布、旧节点占用和重复下载问题；大画布导出使用原生保存入口。
- 改善剪辑预览、低帧率视频回放和竖版字幕，更新项目许可入口与第三方许可、源码说明。

已知限制：影音模型仍可能漏报剪点或写错同音词，字幕与画面需结合原片核对；助手成片的角标排版和仅修改片尾文字仍在继续验证。

## v1.7.27

- Music 3.0 默认生成 44.1 kHz、256 kbps 的 MP3；设置仅展示实际支持的格式，已有 FLAC 设置自动调整为 MP3。
- 企业音乐生成期间持续保持连接，收到完整音频后再保存；连接中断或错误内容不会被当作生成成功，也不会自动重复生成。
- 桌面更新清单和安装包使用广州 COS 下载源，安装前继续校验签名、文件大小和哈希。

## v1.7.26

- 修复开启“减少动态效果”时，删除模型渠道的确认框无法显示的问题。
- 参考图片上传失败时，准确说明本次尚未开始生成，允许稍后主动重试。
- 提交结果仍未知的任务继续保留原记录，避免把查询或取回变成重复生成。
- 深度捕捉组件下载前显示大小并等待确认，优先使用国内下载源，停顿时切换备用源；重启后由用户决定是否继续任务。
- 存储设置集中管理深度组件与参考素材对象存储，支持测试上传、读取和清理；自定义渠道可选择参考素材的传输方式。
- Midjourney 每次生成固定四张图片，四张结果分别保存，重新打开画布仍可查看。

## v1.7.25

- 生成前保存完整参数和参考素材；提交结果不确定时先查询原任务，避免重复生成。已完成结果可继续取回，并限制同时下载数量。
- 优化画布对象命名、参考素材选择和视频设置；参考视频缩略图按需加载，减少大量素材时的等待与内存占用。
- 修复模型菜单定位、明暗主题对比和提示词字号设置；环境自检补充浏览器存储与运行环境检查，诊断内容按账号隔离。
- GPT Image 2.5 开放完整质量与尺寸选项，默认使用低质量档位；成功图片可恢复原图下载，避免未完成回执覆盖结果。
- 支持连接本机及局域网模型服务，并在未设置代理环境变量时继续使用系统代理设置。
- 修复国内视频参数与水印设置，更新对象存储依赖；桌面包补齐媒体探测工具，macOS 安装镜像改进挂载兼容性。

## v1.7.24

- 修复视频未预载时长时「截取尾帧」退化为首帧的问题，解码失败自动回退拉取 H.264 播放副本并弹出截取完成提示；Windows 桌面端启用原生暗色标题栏与深色启动底色。
- 侧栏新增「更新失败排查」，支持打开日志文件夹并在诊断包中导出脱敏的 `update.log` 摘要；准备安装超时区分校验、解压和准备安装阶段。
- 历史媒体入库期间保留用户对画布节点和时间线的并发增删改；修复旧版桌面 WebView 打开画布时因数组方法兼容问题崩溃。
- 外接视频模型需显式选择协议，Sora 协议在提交前提示不支持的多素材限制，新增可复用的 JSON 视频协议；支持 BytePlus 渠道自动识别火山方舟协议与 Dreamina 视频编辑、续写和自动时长。
- H3 首尾帧、角色多视图与 Styles 模式明确比例限制提示；收起 H3 Max 中间帧入口并保留历史残留参数的清理按钮。
- 区分本机凭据错误与磁盘空间不足报错，区分请求尚未发出与提交结果未确认（409），断点续传仅在强校验匹配时复用缓存字节。

## v1.7.23

- 修复画布内旧版未入库媒体节点拦截新生成结果回写，以及点击「继续取回」闪一下又退回报错的问题；生成完成或继续取回时自动补齐画布素材绑定。
- Windows 安装向导简化为一键安装，默认创建桌面快捷方式并在完成后打开软件；直写目标目录消除杀毒软件扫描临时目录导致的“错误 32”，支持直接选盘符根目录、自动关闭运行中的旧版进程，并修复安装界面中文乱码。

## v1.7.22

- 所有视频渠道统一优先取回上游结果；下载中断或链接失效时刷新原任务链接，内置 BeefAPI 还可切换备用文件，无需重新生成。
- 修复工作流多个结果在链接更新后取错素材的问题，并按实际文件识别视频、图片和音频。
- H3 Max、Max Turbo 的时长输入支持小数秒，H3 Max 支持中间帧与参考顺序设置；修复高级设置菜单被弹层遮挡的问题。

## v1.7.21

- 视频生成完成后优先下载上游结果，减少取回等待；下载失败时自动取回同一视频的备用文件，不重新生成。
- 下载中断或长时间没有进展时及时切换备用地址；取消取回会停止当前下载。

## v1.7.20

- 新增 MiniMax H3 和 H3 Max，与 H3 Max Turbo 一起提供人民币报价。
- H3 支持 2K/4K、首尾帧和多图、视频、音频参考；前 5 张参考图免费，超过后显示按张费用。
- 修正 H3 视频请求的画面比例，关键帧视频沿用图片比例。
- 深度动作捕捉等待时间与后端保持一致，重启后恢复原任务；已生成的视频可以继续取回。

## v1.7.19

- 下载更新后只解压一次，并显示校验、保存、解压和准备安装的进度。失败时能看到原因，可以重试。
- 更新前不再把以前导入失败留下的记录当成还没保存。保存失败时可以返回处理、再试一次，或确认后继续更新；继续更新可能丢掉还没保存的修改。
- Windows 安装时如果目录被占用，会自动重试，并显示中文说明和错误码。安装失败时会尽量恢复原来的程序。
- 开启「减少动态效果」后，默认模型菜单会留在屏幕内，可以正常打开和选择。

## v1.7.18

- 新增 MiniMax H3 Max Turbo 视频模型，支持 480p、768p、1080p，显示当前人民币秒价。
- 支持首尾帧、仅尾帧和指定配音；生成结果沿用画布保存与原任务恢复。

## v1.7.17

- 修复 macOS 视频播放器点击全屏无反应的问题。
- 生成结果取回时显示进度、大小和速度，视频生成完成后的下载也会显示；下载中断会自动重试，「继续取回」不会重新生成或再次扣费。
- 结果下载完成后才放回画布，并且只更新相关节点，不会覆盖其他编辑。
- 结果长时间无法写入画布时会结束等待并提示继续取回，不再一直转圈；已生成结果的后台下载支持停止与继续。
- 批量出图时，排队等待不再消耗自动重试次数，只有真正发出的请求才计数。
- 修复 BeefAPI 视频模型被当作文本模型调用而报错的问题；模型很多时设置页和下拉不再卡顿。
- 修复部分 BeefAPI 图片模型因旧协议配置从出图列表消失的问题。
- 诊断包补齐漏掉的任务记录，并附带脱敏的模型配置摘要，便于排查默认模型和渠道删除问题。
- 画布列表、编辑器和文件夹中的删除操作都会先确认。
- 首页新增新手引导，创作入口增加「3D 导演台」和「Beef Agent」。
- 改进字幕与时间线编辑、素材分类与批量操作、模型目录刷新，以及桌面更新失败后的恢复。
- Windows 安装包可以选择安装位置；临时文件被占用时不再阻止存储迁移。
- 内置助手的旧会话保留为只读记录，继续发送消息会自动开启新会话并接上之前的内容。
- 旧会话接续后即使首轮失败、断线或重启，也会复用同一条接续会话并保留上下文。

## v1.7.16

- 音频和视频节点的字幕窗口支持云端自动转写，可读取已连接 BeefTV 账号的转写模型。
- 支持 hy-asr-3.0-preview，识别结果可编辑、保存到画布并导出 SRT；保留本地 whisper.cpp 转写。
- 转写模型与配音、音乐生成模型分开显示，避免使用不匹配的接口。
- 云端转写中断且结果不确定时不自动重复提交，避免重复计费。

## v1.7.15

- 调整工作区侧栏、画布工具与素材面板，保留主题、更新和帮助入口。
- 删除生成中节点时增加确认；切换画布或账号后，旧确认不会误删其他画布内容。
- 版本记录保留本机草稿，可预览和下载；恢复历史版本前先保留当前草稿。
- 修复素材引用菜单意外关闭、点击穿透与键盘导航问题。
- 历史视频仅在悬停或聚焦时加载预览，离开后取消下载。
- Windows 随包提供视频转码工具；无法直接播放的视频按需准备兼容预览，保留原件。
- 改善国内网络下的视频结果取回；正常线路失败后读取同一任务的备用接口，无需重新生成。
- 修复 Windows 连接、画布媒体和滚轮交互问题。
- 新增 Ubuntu 24.04 x64 桌面包，支持随包 CLI 和 MCP。

## v1.7.14

- 兼容通道的助手回复长时间没有新内容时自动尝试恢复，保留已完成操作，仍可随时停止。
- 视频节点自动显示首帧时不再改动画布，避免已准备的生成方案因此过期。
- 修复画布上按 Backspace 意外离开，以及离开或切换画布时删除内容未及时保存的问题。
- 生成方案显示未能开始的具体原因与等待状态；长任务显示已等待时间。
- 同轮多次局部编辑按各画布接续版本，恢复时保留原操作身份；外部删除与本地编辑冲突时保留本地内容并提示处理。
- 修复大画布读取被截断的问题，助手可分页读取完整节点、连线和时间线。
- 修复切换助手模型后仍使用旧模型的问题；恢复未完成轮次时继续使用原模型。
- 修复完全访问模式下工作区画布搜索错误过滤，导致找不到其他画布的问题。
- 旁白剪辑可检测实际停顿，并再次听取裁剪后的音频核对尾字与保留内容。
- 修复素材读取补齐资源后已成功，助手仍显示先前失败提示的问题。
- 删除素材记录时保留画布和历史仍在使用的资源，避免影响已有作品。
- 模型配置支持搜索选择，保留自定义服务和暂不可用的模型设置。
- 改进 BeefTV MCP 的连接状态和管理入口、侧栏收起与社交入口，并提供应用内中文更新说明。

## v1.7.13

- 连接入口改为「连接 BeefTV」，新登录授权和钱包控制台使用 beeftv.app；保留已连接企业账号。
- 创作助手支持图片、视频和音频参考、运行中补充内容与固定版本技能，并使用持久会话恢复中断工作。
- 助手可将已上传素材绑定到画布参考节点；技能选择器支持直接安装 ZIP 和 Markdown 技能。
- 内置助手可选择只读、当前画布或完全访问；跨画布编辑可整轮撤销。
- 切换助手权限后仍可读取已授权的会话素材；修复多图再次生成时新结果被旧画布覆盖的问题。
- 助手可裁剪、排列素材，添加旁白和字幕，并在本地渲染视频预览。
- 助手对话直接显示成片版本，可播放、下载，并在重开对话后恢复。
- 模型回复失败时保留已完成操作，提供继续处理入口。
- 外部 Agent 通过 MCP／CLI 使用完整业务工具，无需在 BeefTV 重复选择执行权限。
- 补齐节点移动、删除、移除连线和模型目录；修复失败更新留下安装缓存的问题。

## v1.7.12

- Seedance 2.0、2.5 统一名称，模型列表不再重复展示真人素材型号。
- 模型选择和助手生成确认显示当前报价。
- 保留旧项目的模型设置，仍可继续使用。

## v1.7.11

- 图片生成前先保存画布节点，保存冲突时停止提交，避免生成完成后找不到结果节点。
- 图片已生成但画布更新失败时保留原任务，可重新加载资源，无需再次生成。
- 修复桌面端“重新加载资源”不可用，以及恢复任务后一直显示生成中的问题。

## v1.7.10

- 真人视频模型统一显示为 Seedance 2.0-真人、Seedance 2.5-真人，模型选择、设置和名称搜索保持一致。
- API 模型 ID、价格与渠道路由保持不变。

## v1.7.9

- 新增 Seedance 2.0、2.5 真人素材版，选择模型时显示价格，标准版保留原价。
- 修复模型目录刷新、分镜工作台恢复设置时可能自动切换到不同收费档位的问题。
- 生成与重试前检查真人素材版的可用状态和报价，助手确认卡片同步显示单价。

## v1.7.8

- 修复部分视频点击预览后页面崩溃、无法播放的问题。
- 修复恢复设置时已关闭的视频声音开关被重新开启的问题。
- 修复 Windows 下载更新包后无法完成校验的问题。

## v1.7.7

- 生成前检查渠道能否读取参考素材，需要在线链接时可直接填写并继续生成，或切换渠道。
- 处理参考素材时显示准备阶段，完成后再提交生成任务。
- 修复部分视频渠道的音频、水印等开关参数导致任务无法解析的问题。

## v1.7.6

- 统一素材库、生成历史与画布素材选择的布局，改进窄窗口显示和应用加载画面。
- 上传素材后切换页面仍会完成上传，返回页面不会重复创建素材。
- 永久删除生成历史前增加确认，批量删除失败的项目可单独重试。
- 提供旧回收站素材恢复入口，保留此前归档的素材。
- 改进素材详情中的图片缩放与视频播放控件。

## v1.7.5

- 桌面更新支持断点续传与自动重试，显示下载进度、速度和剩余时间，并提供更明确的网络错误提示。
- 修复桌面端资产详情中的音视频无法播放：通过本地资源鉴权后读取媒体，重启后仍可播放已保存的作品。
- 修复视频生成完成后，相对下载地址被误判为无效地址的问题。
- 新增可由用户配置地址的全参视频协议，支持图片、视频与音频参考素材。
- 改进自定义模型目录的能力识别与加载超时。
- 修复 macOS 保存媒体时改名丢失扩展名的问题。

Windows v1.6.20–v1.6.22 的旧更新器无法识别新版目录结构，请关闭应用后手工解压新版完整安装包；保留原用户数据目录。v1.6.23 及后续版本可使用应用内更新。

## v1.7.3

- Add guided setup for OpenAI, Google Gemini, Volcano Ark and compatible model services, with searchable catalogs and manual model entry.
- Preserve selected models and explicit protocol settings when refreshing custom catalogs.
- Wait for completed generation results during model tests and preserve actionable authentication errors.
- Encrypt local provider settings, backup settings and custom task headers; omit credentials from the browser's persisted configuration cache.
- Require upgrades from released Windows installers and failed-launch rollback tests against the final Windows package before publication.

## v1.7.2

- Restore the bundled Windows MCP command-line tool and prevent MCP connections from accidentally opening another desktop window.
- Add separate Claude Desktop setup instructions and stop offering connections when installation files are incomplete.
- Keep Windows runtime discovery outside AppData so packaged MCP clients cannot reuse an old virtualized runtime file.
- Start the Windows assistant in the background without opening a Node console window.
- Explain blocked model-service addresses and DNS failures with actionable connection guidance.

- Automatically remove completed upgrade folders after the local workspace starts successfully, while preserving failed upgrades for recovery. Windows also removes its released lock file; macOS retains the empty lock for compatibility with older update helpers.

- Fix the canvas assistant being unavailable when following a default text model from a custom local channel.
- Keep explicit model capabilities, protocol restrictions, and channel credentials in effect when resolving assistant connections.

## v1.7.1

- Choose the canvas assistant model directly beside the message input.
- Start with GPT 6 Astra after connecting BeefAPI, and keep your chosen model when refreshing the catalog.
- Offer Astra, Opus 5.5, DeepSeek V4.1 Flash, and GLM 5.3 when available on the connected account.
- Save model changes before starting the next assistant request.

## v1.6.23

- Add a canvas assistant for drafting scenes, editing nodes, connecting references, and proposing image or video generation for confirmation.
- Keep assistant conversations and canvas changes recoverable across restarts, with conflict checks and per-turn undo.
- Let external agents connect through the bundled CLI and MCP using revocable read-only or read-write access.
- Share canvas operations and generation delivery across manual editing and agents, preserving original tasks during recovery.
- Unify media rendering and workspace backup paths while retaining existing projects, assets, and tasks.

## v1.6.22

- Add a director workbench for staging objects, cameras, motion paths, and shot previews.
- Keep director references and exported previews attached to the correct scene when switching or closing the workbench.
- Preserve shot prompts, camera motion, and independent paths when editing or duplicating scenes.
- Restore the canvas archive import entry in the project library.

## v1.6.21

- Keep copied media nodes on the canvas when regenerating them, including changing a copied video's resolution.
- Upload local Seedance reference media before generation, supporting large files and validating media limits before submission.
- Preserve reference dimensions and use the same media preparation path for built-in and protocol-based video generation.

## v1.6.20

- Keep media file extensions when saving or renaming downloads in the Windows file dialog, while preserving overwrite confirmation and cancellation.
- Use the actual media format for asset-library downloads, including MOV, SVG, WAV and M4A.

## v1.6.19

- Explain account quota shortages with actionable balance, token and plan guidance.
- Distinguish completed videos that could not be saved from generation failures, directing users to recover the original result without paying again.
- Preserve structured provider errors and request IDs through video creation, polling and manual result recovery.

## v1.6.18

- Continue polling the original video task after Windows socket resets or connection aborts instead of failing immediately.
- Retry interrupted media downloads without submitting a new paid generation, while preserving cancellation and retry limits.
- Explain Windows network disconnects clearly in saved task errors and include native Windows recovery regression checks in desktop releases.

## v1.6.17

- Restore the audio toggle for BeefAPI Seedance models so silent video requests explicitly disable audio.
- Repair missing task diagnostics columns when upgrading from preview databases that reused migration numbers, preserving existing projects and tasks.
- Distinguish local task storage failures from model parameter errors and explain when generation has not been submitted.
- Require two complete rounds of real generation acceptance across six image and video paths before publishing desktop updates.

## v1.6.16

- Recover transient video download disconnects using the original provider task, with bounded background recovery for supported video protocols.
- Add “取回结果” to failed video task details on the canvas and in desktop task history; query and download the original result without creating another paid generation.
- Treat lost submission receipts as unconfirmed instead of silently resubmitting; keep explicit rate limits and pre-dispatch rejections retryable.
- Show readable, sanitized task log summaries and prevent late task detail responses from reopening or replacing a different task.

## v1.6.15

- Preserve specific generation errors, request IDs, timings and bounded request history in copied diagnostics, including after reopening a task.
- Distinguish local input and response-size limits, provider failures, and errors while saving or applying generated results.
- Include task image settings, reference counts and limits without copying prompts, credentials or media addresses; preserve request evidence during background polling and clear it when retrying.

## v1.6.14

- Keep canvas task details up to date with the desktop backend while a task is running, including progress, logs and start/completion times.
- Stop detail polling after completion and cancel pending reads when closing or switching tasks; show a retry notice when details cannot be refreshed.

## v1.6.13

- Accept Windows PowerShell ZIP path separators when installing signed depth components while retaining traversal and duplicate-file protection.
- Use the configured Windows/macOS system proxy for optional depth-component downloads, matching the desktop updater and preserving explicit environment proxy/bypass settings.
- Include Windows x64 depth-video processing from v1.6.12 with signed optional runtimes. CPU inference is tested; NVIDIA CUDA support is a community testing preview with a one-time CPU fallback for device failures. First use downloads components, and CPU processing can be slow and memory intensive.
- Expand the director workspace with scene controls, camera following, aspect frames, screenshots and panorama generation history.
- Preserve director scene covers and task recovery context, and improve canvas crop and trim controls at low zoom.
- Check for desktop updates periodically and support downloading and installing from one action while saving work first.
- Prevent late uploads and screenshots from overwriting reopened director scenes; drain panorama result writers before switching workspaces.
- Stamp director cover and output edits before persistence so refreshed canvases retain their previews.
- Install the matching Chromium browser in CI and tolerate subpixel rounding in model-picker layout checks.

## v1.6.12

- Add Windows x64 depth-video processing with the fixed Small model, signed optional CPU/CUDA runtimes, resumable verified downloads, and process-tree cancellation.
- Validate CUDA with a real model probe and fall back once to CPU for device failures. CUDA hardware support is a community testing preview; CPU inference has been tested on Windows with 2-second and 15-second clips.
- Fix Windows PowerShell 5.1 runtime-builder encoding and align the worker's video-duration limit with the app.
- Serialize component installation and stop download verification and extraction when cancelled.
- First use downloads optional components; CPU processing can be slow and memory intensive. Apple Silicon Mac processing remains unchanged.

## v1.6.11

- Fix local reference images being rejected before submitting Wan 3.0 video tasks through BeefAPI.
- Share verified enterprise video contracts across the model catalog, reference validation, and request preparation; preserve explicit protocols for other models.
- Reject unsupported reference types and counts before submission, and retain actionable media guidance in task history.
- Honor installed protocol media declarations and include the shared contracts in container builds.

## v1.6.10

- Check reference-video frame rates on WhatsToken material-conversion routes, including ordinary, fragmented and mixed MP4 files.
- Explain frame-rate, unsupported-codec and asset-access errors with actionable guidance that survives task history reloads.
- Preserve authentication errors and request identifiers when formatting media errors.

## v1.6.9

- Fix built-in BeefAPI Seedance profiles selecting a package name instead of the installed video provider ID, which caused false "interface not installed" failures before submission.
- Repair existing enterprise profiles automatically and accept previously saved OpenAI Videos protocol aliases without bypassing disabled plugins.
- Verify imported and restored Seedance profiles against the shipped provider catalog and test legacy aliases through the installed plugin runtime.

## v1.6.8

- Read missing reference-video dimensions even when duration is already known, and reject unreadable or out-of-range video before submission.
- Validate local and inline video dimensions from the actual file instead of trusting stale metadata.
- Explain pixel-limit failures with the affected reference, actual dimensions and allowed range.

## v1.6.7

- Ask for confirmation before paid Seedance 2.0 standard and 2.5 reference-video generation on affected channels where the requested aspect ratio may not be honored.
- Show frame, edit and extension settings that follow the source media, and explain first-frame compatibility errors with actionable guidance.
- Preserve generated videos and show a notice when their measured aspect ratio differs from the submitted request.

## v1.6.6

- Preserve structured provider error codes when polling Seedance tasks, so temporary route outages do not ask users to change model settings.

## v1.6.5

- Preserve explicit Seedance 2.5 reference/edit/extend task intent in provider requests.
- Recognize temporary model route unavailability as an actionable provider error.

## v1.6.4

- Restore Seedance image, video and audio references for built-in BeefAPI models after catalog import and configuration reload.
- Migrate the old built-in zero-reference profile while preserving unrelated custom limits, and align Seedance submission with the Videos API.
- Recognize Seedance capabilities for OpenAI Videos model profiles in both frontend and backend validation.

## v1.6.3

- Preserve explicit first/last-frame roles and adaptive aspect ratios for Seedance 2.5, including official model aliases and BeefAPI Enterprise requests.
- Keep reference generation distinct from frame, edit and extension constraints; retain explicitly selected reference and extension modes.
- Add a supported-mode selector to the professional video canvas and explain when output parameters follow input media.
- Explain nested TaskTypeConstraint failures with actionable guidance and retain the same message and diagnostic IDs after task reload.

## v1.6.2

- Retire the unfinished built-in Agent product surface: the canvas dock, creation entry, home capability card, Agent query parameters, Agent settings and the `/agent/*` API are no longer reachable, so partially working Agent flows can no longer be entered by mistake.
- Enforce the retirement at the product boundary: generic task creation, task retry and the task worker refuse `cloud_agent`, `cloud_agent_step` and `agent_memory_compact` work instead of executing it as an ordinary paid text generation, and the periodic Agent memory compaction no longer runs in the background.
- Keep historical Agent runs, profiles, memories and tasks in place with no destructive migration.
- Manual creation and generation keep their existing authorization, quoting, approval, idempotency and cancellation behaviour on the canvas and in the creation workspace; canvas editing and connections, projects, assets, local storage, model channels, the built-in BeefAPI connection and the v1.6.0 depth workflow are unchanged. The retired Agent approval and memory endpoints are removed together with the rest of `/agent/*`.
- Remove the unused local `AgentPort` wiring, the test-only `generation.Engine`/`Deps` wrapper that had no production caller, and the unreferenced experimental `cmd/mcp` stdio entry.
- Simplify the core CI gates to the checks that guard the local product surface.
## v1.6.1

- Explain input and output moderation failures by text, image, video and audio, including copyright, privacy and counterfeit-content restrictions.
- Preserve specific failure guidance and request IDs when reloading task history; avoid attributing general moderation failures to real-person references.
- Distinguish upstream billing problems, configured usage limits, concurrency limits and model permissions, including errors wrapped in generic request codes.
- Keep uncertain submissions and unchanged moderation failures from automatically generating another request.

## v1.6.0

- Add depth action capture to the canvas video-processing menu on Apple Silicon Macs, with an optional local runtime and separately cached Small model weights.
- Download and verify depth components from the BeefTV release, with a Hugging Face fallback for model weights and visible task progress.
- Keep video first-frame posters visible until hover playback presents a decoded frame, preventing black flashes when playback starts or stops.
- Preserve current generation, reference-media, desktop-update, and task-retry contracts while integrating the new workflow.

## v1.5.9

- Validate reference image dimensions, aspect ratios, file sizes and audio/video duration using each model's configured capabilities before submitting.
- Preserve supported reference counts, resolutions and durations instead of silently dropping media or downgrading requested settings.
- Support local and inline reference audio for BeefAPI and native Ark channels, while retaining provider-specific audio-only rules.
- Show actionable reference conversion and request-size errors in both canvas nodes and task history, with safe diagnostics and no unsafe unchanged retries.

## v1.5.8

- Add a persistent light/dark switch to the workspace sidebar, with matching home, asset library, menus and settings surfaces.
- Restore canvas appearance controls with light, dark and custom modes; keep each canvas appearance independent from the workspace theme.
- New canvases follow the workspace theme unless an explicit default appearance is saved.

## v1.5.7

- Desktop update checks and downloads now use Cloudflare-hosted files, preserving signed manifests and package integrity verification.
- Publish immutable platform packages before switching the update feed, with verified downloads and protection against incomplete or older releases.
- Check Seedance reference audio total duration and explain gateway media validation failures with the affected clip and actionable limits.

## v1.5.6

- Validate Seedance reference audio/video duration before submission and preserve duration metadata for character voice samples.
- Explain material conversion failures with actionable duration limits and retain request identifiers for support.
- Keep existing task polling available and prevent unsafe resubmission while provider acceptance is uncertain.

## v1.5.5

- Desktop update checks and downloads now use the current user's static HTTP/HTTPS system proxy on macOS and Windows when no explicit environment proxy is configured.
- Keep a manual update check in the sidebar and show a retry action when checking fails, instead of hiding connection failures.
- Preserve proxy bypass rules, signed manifest verification and package integrity checks throughout redirected downloads.

## v1.5.4

- Generation failures now explain the cause and the next action across canvas nodes, task history and custom channels.
- Distinguish content moderation, account quota, provider billing, invalid parameters, rate limits, uncertain submissions and failed result downloads without guessing refunds or the offending input.
- Preserve safe error codes and request identifiers for support, including business errors returned with HTTP 200 and JSON errors inside media downloads.
- Prevent unsafe unchanged batch retries; edited prompts and reference media can be submitted as new attempts after moderation failures.
- Cover all 42 currently declared BeefAPI error codes with a shared frontend and backend regression contract.
- Improved the shared model picker with a viewport-safe, internally scrollable layout and consistent single-line model options.
- Removed redundant model icons, secondary descriptions, and stale option backgrounds from model selection UI.
- Restored native right-click paste behavior in canvas prompt editors and added regression coverage.
- Added regression coverage for generation output delivery, model picker overflow, and local generation error handling.
- Added a canonical local app update script to keep one installed qisiTV application instead of accumulating duplicate builds.

## v1.5.3

- Desktop builds show the installed version in the sidebar and check for published updates on startup.
- Signed updates can be downloaded in the app, then installed with an explicit restart while keeping local projects, assets, settings and connections.
- Pending canvas, director and timeline saves are checked before restarting; failed downloads or verification leave the current installation intact.
- Maintainers can build and publish signed macOS and Windows update packages from main. Existing installations need one manual upgrade to this version before in-app updates are available.

## v1.5.2

- Improved canvas node rendering and inline image cropping, annotation, and local redraw interactions.
- Rebuilt the recycle bin with a fixed two-row viewport, selection, recovery, and confirmed permanent deletion.
- Fixed project cover selection across media nodes and canvases, including fallbacks and centered empty placeholders.
- Added a short product demo and updated the README branding.

## v1.5.1

- Initial public upstream snapshot.
- Local-first AI video workspace with image, video, audio, text, asset, canvas, and model-channel workflows.
- BeefAPI remains a built-in local channel while its model catalog is discovered dynamically.
