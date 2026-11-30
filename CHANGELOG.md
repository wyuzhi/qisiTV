# Changelog

All notable public changes to BeefTV are documented in this file.

## Unreleased

## v2.6.3

- 画布模型能力面板、常用置顶与自带 Key 模板配置升级（#723）：画布参数浮窗升级为四列比例网格与自定义宽高输入（支持宽高比锁定及 0.5K–4K 档位），支持服务端与自定义渠道动态声明的图片多格式（PNG/JPEG/GIF/SVG 含非 HTML 格式校验与 MIME 嗅探纠偏）、扩展参数折叠摘要、视频联网搜索，以及音频音色/语速/声调/音量控制；模型选择器新增「常用模型」置顶与个人隐藏，刷新与重启后完整保留；自带 Key 与自定义协议插件支持一键套用常见模型能力模板，并新增音频与文本能力可视化编辑及视频自动时长配置支持。
- 任务重试、系统时间报错提示与状态轮询稳定性修复（#721、#726）：修复部分失败任务点击「重新生成」被误拦截的问题，手动重试未提交的官方托管任务时自动刷新最新连接凭据与官方域名，并同步清理连接断开或目录同步后残留的旧域名；细分电脑系统时间偏差导致的证书连接失败提示，直接指引开启自动同步时间；托管媒体任务在查不到任务记录时改为按次退避并在连续缺失后转入可安全「继续取回」状态，同时消除后台失败图片恢复的同轮重复查询并按年龄退避，避免任务长时间卡住与无效高频轮询。
- 代码与结构清理（#720、#724）：移除已退役的独立创作历史页、语音原型测试页及冗余样式与封装，进一步收紧结构与死代码预算。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.6.2

- 内置助手与外部 MCP 开放生态配置及升级保留（#717）：支持把第三方 API Key 与接口文档直接交给内置助手或外部 MCP，完成模型渠道增量配置、自定义协议插件编写/离线试跑/安装、插件与技能市场及 GitHub 技能安装与多文件私人技能编辑，并内置开放生态引导技能；修复桌面端切换存储目录后用户已安装插件失效的问题，自定义协议插件使用独立前缀与官方内置插件隔离，升级后完整保留；涉及渠道、插件与技能的写操作统一走精简单次确认卡与全链路敏感信息脱敏。
- 联网搜索与网页文档读取（#717、#718）：内置助手新增联网搜索与网页文档读取能力，连接 BeefTV 官方算力开箱即可使用；自带 Key 用户可在「账号设置 → 通用设置 → 联网搜索」配置 DeepSeek 官方、Tavily、Exa 或自定义兼容搜索接口；网页读取统一遵循桌面默认出站策略，兼容 Clash / Surge 等系统与 TUN 代理，并支持直接读取本机及局域网文档（显式关闭私网出站的多租户部署仍严格拦截私网与保留地址）。
- 代码清理与仓库质量门禁加固（#710–#716）：清理旧版剪辑插件残留模块与未用依赖，补齐第三方开源许可审计与只读仓库卫生检查并接入 CI 质量门禁，同步更新代码地图与公开文档。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.6.1

- 画布实时同步修复与 Mac 桌面端连接稳定性治理（#707）：修复桌面端（特别是 macOS `WKWebView`）切换画布时本机实时通道连接未释放、占满连接池后导致外部 MCP / Agent 操作画布（上传或生成素材、建节点、连线）长时间不刷新甚至本地接口超时的问题；改为事务提交后即时推送画布变更、同窗口重连自动回收旧连接，补齐后台加载与重放的画布通知及素材库缓存刷新，并在问题诊断中新增本机回环超时识别。
- 内置创作助手与外部 MCP 能力域、官方技能与画布控制升级（#703、#705）：将内置助手与外部 MCP 整理为 7 个统一能力域与按需发现体系，`beeftv mcp serve` 默认精简为 17 个高频与发现入口（保留 `--all-ops` / `--all-business-tools` 兼容参数），同步内置 5 个原创 MIT 官方技能；新增免费本地抽帧、音画分离与画布摘要操作，开放首/中/尾帧显式接镜与时间线多行字幕解码；将 Topaz 画质超分与视频智能擦除纳入统一花费确认、本片预算包与外部护栏，并新增画布界面控制桥（支持聚焦选中节点、缩放适配视图及打开/跳转时间线播放头）。
- 分镜参考连线同步与参考视频离线估价说明（#704、#706）：修复从分镜行拖出或挂载图片/视频节点及增删分镜关联资产时未同步建立或清理参考连线，导致目标节点提示词出现红色断链并阻断生成的问题；补齐含参考视频按 Token 合并计费及最低时长保底的离线估价说明，与线上计费提示保持一致。
- 桌面自动更新与深度捕捉组件独立发行源（#700）：桌面端自动更新清单与深度捕捉组件切换至 BeefTV 独立更新源 `updates.beeftv.app`（国内同步 CNB 镜像）。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.6.0

- 画布时间线升级顶栏一等入口、本机原生 FFmpeg 合成与视频行内精确裁剪（#683、#685、#689）：在画布顶栏直接提供「时间线」入口（空画布也可随时打开编排与预览），成片合成默认切换为本机后端原生 FFmpeg 渲染并直接绑定回画布，免去浏览器端导出再二次上传；补齐画幅比例切换、片段分割、独立音画轨道与音量调节、字幕编辑以及浅色模式预览文字对比度修复，同时退场不可达的旧版剪辑工作台插件与设置页无效开关；画布内视频快捷裁剪支持手动输入起止时间、整秒吸附与精细微调，方便精准卡在 30 秒等目标时长。
- 内置创作助手本片预算包、原地审批与长对话顺滑运行升级（#687、#688、#690）：新增「本片预算包」与对话内原地审批卡片，支持按画布设置本片预算上限并在授权范围内自动推进整片制作，侧栏实时显示剩余额度与一键撤销入口，无报价模型需显式勾选确认；底层接入 Pi 1.6.0 原生信号唤醒、繁忙态跟进消息顺滑交接、单调媒体缓存与创作态自动压缩钩子（长对话自动压缩时保留分镜、素材 ID 与当前技能指针）；统一流式单层重试与已出正文零双扣保护，将真实网络或上游中断原因完整透传至侧栏展示与诊断日志。
- 内置助手与外部工具影音理解、语音转写升级（#691）：影音审片去除单模型硬编码并打通前后端多模态能力发现（支持按模型能力选用视频、音频与图片审片）、升级首/中/尾关键帧抽帧与超短视频/变帧率兜底，新增本机免费 Whisper 与云端转写模型语音转写能力（同步开放给外部 MCP 工具，云端转写按统一授权机制受控），并补齐多模态上下文处理扩展边界与 DeepSeek Harness 插件单源同步校验。
- 画布任务取回、删除画布、文本流式输出、模型能力与默认官方源更新（#662、#686）：右上角活跃任务面板重新保留正在取回结果的任务并补齐「停止自动取回」/「暂停下载」操作，修复停止取回丢失已生成内容以及红「失败」角标与「系统正在自动取回」同屏矛盾提示；为删除画布增加有界空闲等待并跳过损坏项目的阻塞快照，修复删画布无响应或刷新复活；画布文本生成节点接入实时 SSE 流式吐字、后端上游流空闲超时与空文本保护，避免一直加载等待；移除前端 MOSS 生图模型硬编码能力覆盖，并在前后端保留服务端或自定义渠道显式声明的模型能力配置；官方服务与技能市场默认入口切换至 `beeftv.cn` 并无缝保留存量 `beeftv.app` 账号与配置兼容；特别鸣谢新增「优云智算」赞助商。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.5.1

- Midjourney v8.2 风格参数面板与默认 2K 生图尺寸调整：新增 Midjourney v8.2 风格参数面板（支持 Raw、质量、风格化、构图多样性、排除词与风格/个性化码，提交时自动拼接且提示词手写参数优先），扩展 1K/2K（`--hd`）16 档尺寸预设（含 `21:9`），支持提示词输入 `--ar` / `--hd` 时实时同步尺寸与估价及不兼容旧后缀一键清理；统一前后端默认 2K 标准像素预设（`16:9` 调整为 `2560x1440`、`9:16` 调整为 `1440x2560`、`21:9` 调整为 `3024x1296`），确保全部比例默认 2K 总像素均不超过 `2048×2048` 以避免第三方渠道按 4K 计费，并完整保留对历史已保存像素尺寸的 2K 解析与兼容。
- 画布交互、局部重绘与插件卡片排版修复：将局部重绘模型选择器提升至底部栏常驻展示并持久化用户的局部重绘模型偏好（支持不可用时自动回退），补齐模型选择器展开时按 `Escape` 优先关闭浮层、不误退出局部重绘；编排工作流画布支持触控板双指平移、`Ctrl/Meta + 滚轮` 围绕指针缩放以及空白左键/中键/`Space + 左键` 拖拽平移，修复窗口失焦卡住拖拽遮罩与编辑当前选中节点时视口回跳；修复分镜脚本节点「+ 关联」/「更多操作」及文本编辑器「插入链接」浮层点击双切闪闭（#672）；修复插件管理卡片「已启用」标签逐字竖排折行与「卸载」按钮裁切。
- 项目列表防卡死、内置助手启动稳健性与 Windows 更新版本号同步：分页读取项目列表时遇到单行损坏记录自动安全降级，不再拖垮整页项目列表；放宽项目列表读取超时并为本地存储锁、IndexedDB 与操作日记增加有界超时及降级，避免桌面端卡片永久卡在「本地保存中 · 正在写入本地结构...」；优化内置创作助手冷启动轮询宽限与权限失效中文提示，并将 `agent-host` 插件与外部 MCP 同步移至服务监听后异步串行重载、补齐能力描述符懒恢复与已挂载会话刷新；修复 Windows 应用内自动更新后卸载注册表 `DisplayVersion` 未同步更新导致 DeepSeek Harness 插件误判版本过低的问题（#666），随包插件改为优先读取随包 `cli/beeftv.exe --version` 并安全兜底进程启动异常。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.5.0

- 内置创作助手 2.0 全面升级与侧栏视觉重设计：支持任意文档上传与读取（涵盖 PDF、Word、Markdown、表格等，支持扫描版 PDF 转图识别且不污染个人素材库）、`file.export` 交付文件预览与下载卡片，以及单次最多 16 项文件或画布参考素材；新增思考深度切换、实时上下文占用与手动压缩、任意历史回复一键「分叉试稿」；推出项目级共享「创作设定集（Creative Bible）」，统一管理画风规范、角色档案与场景档案，内置助手与外部 MCP 读写同源；新增工具按需发现、批处理执行与 `/agents` 内置助手外部 MCP 服务管理，支持多模型/混合媒体合并单卡确认、单会话小额免确认额度以及外部 Agent 非阻塞付费生成护栏（允许直接生成/仅提草稿策略切换、单次/每日预估上限与今日已预估消耗），并放开单轮与批量操作条数限制；全面重构内置助手侧栏与设定集抽屉（精简顶栏窄宽/运行态自适应折叠、输入框底部单行外置控制轨、统一卡片与深浅双色层次），同时加固 Claude、Gemini、OpenAI Responses 与 Completions 四协议自带渠道（BYOK）兼容性。
- 画布媒体工作流、本地素材自动导出与批量下载升级：桌面端支持按项目自动保存生成结果到本地目录及一键下载全部项目素材，画布批量下载默认沿用节点原名、不再强制拼接序号前缀；整合优化图层拆分排布、画布内视频快捷裁剪与局部重拍、AI 画质提升节点交互及活跃任务面板；修复视频全屏退出与空格键播放、竖图缩放比例、个人素材库文件夹筛选、停止取回与多角度编辑器图片预览问题。
- 应用内网络代理直连、新模型协议适配与诊断稳定性修复：桌面端新增应用内网络代理配置与直连控制；新增百炼 `Wan 3.0` 与 `Qwen Image 2.1`、`vLLM-Omni` 及 OpenAI Videos Media JSON 协议支持，模型接口格式选择器升级为分组引导，补齐 Qwen 思考开关并修复目录刷新阻塞热更新与本地密钥读取报错归类；清晰呈现停用模型原因、参考素材上传与对象存储具体拒绝原因及网关超时（524）后的可确认重生成入口，彻底清理已删素材在生成历史中的残留并统一全链路磁盘流式媒体下载。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.4.5

- 内置创作助手稳定性全面升级与 `pi 1.6.0` 运行时更新：修复自动续跑后点击「确认并制作整片 / 生成」报错 409 或无响应的问题，将生成提案、确认授权与续跑校验统一收归 `GenerationOrder` 单一来源并保留旧数据只读兼容（外部客户端不能直接提交内置助手生成单，需在界面或通过 `beeftv approve` 确认）；修复冷启动状态探查阻塞导致的「助手暂时用不了」提示及冷启动首秒历史接口 503 噪音，状态探查即时非阻塞返回启动中/繁忙态并在就绪后自动恢复；升级内置助手底层 `@earendil-works/pi-*`（`1.5.0 → 1.6.0`，纳入批量工具调用取消补全、未捕获 `AbortError` 与 OpenAI/Anthropic 协议兼容修复，保持 0 自动重试防止静默多扣费）；修复 `media.overview` 多余版本校验、独立画布同回合新绑定成片按素材审片误拒 `scope_denied`、脚本输出 `/events` 体积上限（提至 `256 KiB`）与确认接口 `1 MiB` 放宽；合并去重画布加载 `/assets/batch` 并发请求风暴，修复侧栏多条失败提示横向粘连成一行的问题，并打通新版诊断库采集与模型结束态记录。
- 官方算力无感热同步、声音克隆参考与有声无画视频兼容回退：BeefTV 官方算力模型目录与价格升级为 `ETag/304` 与内联价格静默热更新，无需手动刷新即可获取最新模型和实时计费；声音克隆与音频全能参考按服务端能力动态放行参考音轨，补齐画布连线与本地音频直传；视频播放器新增有声无画与不可解码视频轨检测，统一自动回退兼容 H.264 转码播放。
- 插件隔离、大画布稳定性与自定义渠道修复：加固插件异常 OOM 隔离与安装目录布局，修复自定义渠道（BYOK）生成确认卡死、切画布偶发丢节点、大画布读取超时及托管视频约束校验问题。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.4.4

- 桌面端大工作区冷启动阻塞与内置助手启动修复：修复包含大量画布、资源与历史任务日志的本地工作区在首次打开时因后台清理占用单连接 SQLite 与存储写锁导致前端工作区引导超时（`bootstrap_timeout`）的问题；启动期仅消费轻量待删队列并将全库归档与孤儿清理延后 20 秒、支持忙时自动退避重排；资源引用快照移出写锁并改为单源注册表与主键范围分块扫描，快路径跳过重复文档解析同时保留直接外键与孤儿行防护；内置创作助手改为后台异步拉起（启动期间状态立即返回「启动中」）、支持可取消关闭与超时强制回收，前端工作区引导与本地模型配置请求超时同步放宽至 15 秒。
- 大视频 4 并发分片直传、1 GiB 工具上传上限与全链路 2 GiB 磁盘流式下载：对象存储分片直传升级为 4 并发上传并支持确定性错误优先级、即时取消与断点进度续接（不再回闪 `0%`）；视频超分与智能擦除按服务端能力动态对齐最高 `1 GiB` 上传上限（旧服务端自动安全回落 `200 MiB`，普通生成式参考视频保持原限额）；桌面端上传与成片落盘上限提升至 `2 GiB`，托管、兼容、声明式与自定义渠道视频结果下载、断点续传、磁盘到磁盘音轨补回与落库全程走磁盘流式处理，避免大视频占满内存，并清晰区分本地保存失败与网络下载失败；创作页与项目素材同步兼容资源引用型视频结果。
- 视频超分纯元数据估价与统一零拷贝预检：视频超分估价改为纯元数据单路径，移除估价期静默上传兜底，并与字幕擦除共用单次打开零拷贝预检及真实宽高/时长回填；统一单源大小限额校验与 4xx/5xx 真实中文报错透传，环境检查补充 `ffprobe` 可执行性检测。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.4.3

- 画布图片重绘、生成状态与右键媒体复制升级：局部重绘统一保留当前所选图片模型，不再隐式改换其他模型；支持原生蒙版的模型沿用原生重绘，支持参考图但不支持原生蒙版的模型自动使用选区标记图并在本地后端按蒙版融合（保留未选区域原图像素与原图尺寸，融合在保存任务结果前完成，中断恢复不重复计费）；表情调整与角度调整复用同一套图片编辑链路并支持原生多图批次输出，仅支持文生图的模型会在重绘前明确提示。图片与视频节点在排队、生成中或结果取回期间统一隐藏上方处理栏，完成后自动恢复；画布右键菜单新增「复制图片」（直接写入原图到系统剪贴板，失败明确提示、不再降级复制地址）与「复制视频」（桌面端生成独立视频副本写入系统文件剪贴板，避免外部应用修改原素材），原有「复制节点」/ ⌘C 保持不变。
- DeepSeek Harness 插件双模式免安装运行与 Windows 私有控制面：官方 `dsh-beeftv` 插件升级至 `0.2.0`（支持 npm 官方源与国内镜像安装），同时支持「直连本机 BeefTV」与「免安装独立运行」两种模式——未装桌面端时可自动拉取并校验签名运行环境独立启动，已装桌面端时优先直连并共享同一份数据与登录态；桌面端新增 Windows 私有命名管道控制面与离线 `beeftv --version` 版本检测。
- 旧版 macOS WKWebView 启动兼容与诊断加固：修复 macOS 12.3–13.2（Safari 15.4–16.3 内核）首次启动因正则后行断言与 ES2022 类 `static {}` 初始化块触发语法错误导致工作区引导失败的问题，降低前端构建目标、修补相关第三方依赖并加入构建产物语法防回归门禁；诊断包与环境检查补充真实操作系统版本号与引导阶段错误记录。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.4.2

- 内置创作助手整片提案崩溃修复与跨版本兼容：修复通过内置创作助手发起不含参考图的整片生成提案（例如文生图节点）后，再次打开画布触发页面报错异常的问题；后端新建提案统一输出空参考数组并归一化历史提案与任务校验比对，升级前已保存的历史提案、确认授权与进行中任务在升级后均可正常打开、确认与续跑。
- 画布顶栏长标题与素材接口修复：修复 macOS 与 Windows 上画布名较长时左上角画布切换按钮文字向左右溢出、与项目标题及保存状态图标重叠的问题（长名称自动省略并保留完整悬停提示）；修复删除不存在的素材记录时误返回 500 的问题，改为返回清晰的 404 提示。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.4.1

- 桌面端首帧显示、无响应弹窗移除与睡眠恢复修复：修复 macOS 安装包内画布本地视频节点无法显示首帧的问题，并支持在服务封面异常时自动回退前端取帧、兼顾视频首帧构图与片头黑场；移除容易在选图、后台切换或系统休眠时误弹的「页面暂时无响应」定时看门狗弹窗（macOS 顶部菜单保留故障排查、诊断包导出与安全模式重载，Windows/Linux 可在「设置 → 问题诊断」导出诊断包或切换仅缩略图模式，并修正诊断日志截断以保留最新记录）；修复单机休眠唤醒后任务租约误中止，并取消创作分析单次心跳失败即强杀。
- Windows 配置自愈与任务结果取回修复：修复本地模型主配置文件损坏后设置页保存持续报错死锁的问题，损坏主文件自动隔离留证并从 `.bak` 备份恢复可写，同时为 Windows 文件替换增加防杀软占锁短重试与清晰中文提示；解除点击「取回结果」时的 4 秒前端短超时限制，下载遇连接断开自动切换全新连接重试并明确区分下载断连与生成失败，修复任务成功后的重复交付、避免交付或登记失败时误记完成日志，并修正取消中状态码。
- 本地 SQLite 单源存储、冷启动按需加载与画布交互优化：项目列表升级为按需摘要加载，大量重画布项目冷启动时不再逐张拉取完整详情，并修复桌面冷启动偶发清空画布摘要或未保存草稿的问题；画布文件夹、画板、创作对话与素材库收敛为本机 SQLite 单源读写，清理旧版浏览器镜像与历史废弃代码；支持画布标题原位编辑并优化窗口切回后的同步恢复。
- 模型能力驱动与内置助手升级：已声明视频模型的能力控件、参考素材约束与预计费用改由服务端实时目录与统一估价接口驱动，移除 H3 与人像档模型的客户端能力与报价硬编码，单张连线图给不支持参考模式的视频模型提交时自动匹配首帧生视频；移除内置创作助手官方渠道模型白名单限制，支持直接选用目录内所有具备文本对话能力的官方模型。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.4.0

- 大画布内存、媒体流式直出与崩溃自愈升级：重构桌面端媒体加载与预览管线，视频播放改走本机流式直出、限制同屏活跃播放器与资产视频封面解码、取消桌面端冗余浏览器全量缓存并停止空闲轮询与静置空转，大幅降低大画布和低配设备的内存与 GPU 占用；新增后端直出诊断包、仅缩略图安全模式重载与无响应看门狗，并在原生文件/目录框打开期间暂停看门狗、修复 Windows 无响应弹窗支持「取消 / Esc / 关闭」继续等待。
- 桌面端批量下载原生直拷与文件命名同步：桌面端多选批量下载素材改由原生后台流式直拷到所选目录，不再把大视频与高清图塞进页面内存或误跳报错页，重名自动追加序号防覆盖；导入本地文件时画布节点自动沿用原文件主名，单图与单视频下载及全屏预览保存同步沿用节点名与原格式后缀。
- 画布增量保存、跨机导入与任务取消恢复：画布本地保存升级为实体级增量合并提交，并清理旧版冲突锁死与冗余同步分支，并发生成与实时拖拽编辑不再出现单人「版本冲突 · 未保存」；跨机导入 `.zip` 画布备份统一重映射整树嵌套媒体（含图片节点多版抽卡历史）并对缺件安全降级；取消后结果未确认的任务不再无限轮询，可直接确认重生成；单机本地写路径跳过多余的多租户配额统计与空闲扫描。
- 创作工作台统一体验、Windows 更新加固与前端依赖安全升级：统一图片/视频生成面板、模型供应商选择、参数记忆与全屏预览菜单，修复 macOS 多轨剪辑面板折叠与片段分割时长截短问题；Windows 自动更新准备阶段新增文件占用重试、早退检测与清晰中文失败诊断码；升级并加固前端依赖中的已知安全漏洞。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.3.2

- Windows 内置创作助手画布读写修复：修复升级至 `v2.3.1` 后 Windows 桌面端内置创作助手无法读取或修改画布（提示请求被中断、返回失败）的问题；本地命名管道连接正确归一化读超时与关闭错误，连续对话复用同一连接时不再提前取消后续画布读写请求。
- 合作伙伴展示更新：特别鸣谢新增「Infistar 无限星河」合作伙伴与一键接入说明。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.3.1

- 插件渠道兼容、LL2 新模型与合作伙伴热更新：修复升级至 `v2.3.0` 后外部第三方渠道插件在桌面端「一键配置」失效或误报环境提示的问题（已有插件无需重装即可恢复）；官方内置插件与「连接你的模型服务 -> 合作伙伴」支持后台在线热更新与新合作方免发版上架，表单新增一键跳转获取 API Key 按钮与新合作方提示，合作到期后自动隐藏推荐入口并继续保留已保存渠道；「LL2 (DMC)」升级适配 `wan3.0-video` / `wan3.0-video-prime`（自动修正旧配置中的分辨率与比例选项），预置模型增至 16 款（新增 `Seedance 2.0 Mini`、`Seedance 2.5` 与 `Super Vega` 系列等 7 款）。
- 单人物替换工作流、分镜素材批量关联与画布流畅度提升：画布工作流库内置「单人物替换工作流」（需先启用支持参考视频的 `Seedance 2.0 Fast` 模型），支持视频分段准备、逐段生成、中断恢复与保留原音轨合成；分镜表资产栏支持直接选取画布已有素材、多选分镜行批量关联画布素材，并支持只对选中镜头批量生成分镜图或视频，视频节点右键菜单新增提取纯音频节点；优化多节点画布放大与平移流畅度，修复多角度节点缩略图加载、窄窗口时间线返回画布入口与片段拖拽边缘自动滚屏，并在参考素材上传失败、对象存储权限不足或公网地址不可读时给出具体中文原因。
- MCP 调用记录与账号、模型、提示词设置升级：左侧导航「插件」下方整合 MCP 管理入口，新增近期调用记录（展示时间、客户端、工具、模型与已结算费用）并简化连接配置布局；模型服务支持搜索筛选模型，账号设置补充切换账号、带确认的退出登录与问题诊断页；画布提示词预设支持重命名并修复深色模式保存按钮显示，偏好设置新增图片与视频自定义反推提示词及生成完成提示音开关。
- 桌面存储迁移回退、深度组件国内镜像加速与 macOS 内置媒体工具：桌面端自定义存储目录配置重启持久生效，目录迁移异常时自动回退至原可用目录，插件加载异常时瞬时网络或读取中断会在重启时自动清除、其他加载异常在插件更新到新版本后自动恢复；深度捕捉组件优先从国内高速镜像下载并在慢速或不可达时自动切换备用源；macOS 安装包随包内置 `FFmpeg` 与 `ffprobe` 原生媒体处理工具及对应开源源码声明。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.3.0

- 升级须知：「Eagle 素材库」「AI 提示词优化器」「AI 审美批改」「媒体转换节点」四款社区插件改为在插件市场精选推荐中按需安装；之前保存的 Eagle 服务地址与「默认写入文件夹」会自动保留，打开包含这些节点的旧画布时如尚未安装会直接提示前往插件中心安装。
- ComfyUI 与 AutoDL 工作流更新：本机与局域网「ComfyUI」插件支持含注释或跳转节点的工作流、画布画面比例与时长自动带入以及自定义采样流程的正向提示词识别，工作流在远端增删节点后重新读取即可原地更新；云端「AutoDL ComfyUI」内置连接更新至新版工作流列表。
- 画布图片抽卡历史与看图工作台：同一图片节点重新生成时保留历次结果叠放在后方，双击可进入看图工作台切换回看或双图并排对比，右侧新增生成信息栏显示模型、比例、分辨率、像素尺寸、文件大小、完整提示词与生成时间；底部参考图栏改为点击缩略图预览原图、点击名称插入 `@图片` 引用。
- 视频处理、参考顺序与音视频分离：新增画布视频智能擦除（支持去字幕增强、字幕提取翻译、去水印与隐私打码）；视频全能参考固定按画布参考槽位顺序编号，区分首尾帧与固定槽位角标，不再随提示词书写顺序变动；音视频分离输出可直接用于参考生成的音频格式并补充右键菜单入口；修复部分自定义视频渠道结果地址嵌套时取不回及模型专属参数串用的问题。
- 生成报错定位、内置助手与桌面启动流畅度：生成或审核未通过时写明具体阶段原因与扣费状态，支持一键定位对应参考素材，未修改提示词或参考素材就重试时会先确认；内置助手支持直接跟随 Gemini 原生对话接口、消除启动初期误报并自动结算中断对话；问题诊断默认打包最近 7 天记录并在导出后自动打开所在位置；即使安全软件拦截本机默认连接也会自动切换内置通道并清理异常退出的残留占用，加快画布打开速度并改善多视频缩放流畅度，修复更换项目封面报错与编辑浮层重复刷新问题。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.2.5

- 画布素材上传与替换修复：修复图片、视频上传完成后偶发重新出现「上传中」遮罩的问题，减少生成轮询期间无改动的重复保存；对已有节点执行本地文件替换、素材库替换、在线链接导入或剧本文档导入时立即停止原生成请求，不再被滞后返回的旧任务覆盖，上传后的文本与剧本节点仍可继续发起 AI 改写和分镜生成。
- 桌面端缩略图显示、分镜脚本与批量下载修复：修复桌面端画布历史节点、参考栏、`@引用`、文件夹预览及导演台立牌与 3D 模型资源加载破损或空白的问题，上传失败直接显示具体原因并在取消后自动清除进度提示；分镜脚本节点连接上游故事文本后可直接点击「生成分镜」（独立分镜不再强制连接画风板）；修复画布节点错落摆放时批量下载编号顺序不稳定的问题。
- 画布视频截帧与音视频分离升级：桌面端视频首尾帧、关键帧截取与音视频分离优先调用本机原生处理，解决尾帧落入无画面音轨区间导致黑图、带起始偏移视频分离出空音轨以及网页解码异常后后续操作受阻的问题，并在诊断包中补充处理记录。
- 内置助手大型技能与长文档读取升级：放开内置助手选用技能的单文件大小与同时选用数量限制（保留压缩包 200 MB 解压安全上限），改为按行分段读取并自动补全技能版本信息；内置助手读取超长文本节点时识别总字数并按需分段读取。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.2.4

- 修复桌面端「Eagle 素材库」插件无法加载缩略图、下载原文件或导入画布报错的问题，支持直接保存原文件到本机并优化多图浏览时的内存释放。
- 自定义模型服务支持无 `/v1` 版本前缀地址与手动模型管理：服务地址末尾加 `#`（如 `http://127.0.0.1:8080#`）即可按原地址直连不带 `/v1` 的网关；手动添加的模型支持直接改名或删除；补齐外部渠道 `seedance-2-5` 型号最高 30 秒时长识别。
- 画布文本与提示词编辑修复：修复提示词输入框长按退格键时偶发中断、多出空行或删空后误触发页面后退的问题；修复图片和视频「反推提示词」生成的文本节点清空内容后仍残留旧文字或重复弹出编辑栏的问题。
- 个人资产库分页计数与生成历史视频预览修复：个人资产库改为在分页前完成筛选与计数，修复每页显示数量偏少、分类计数与总页数不一致及关键词误匹配的问题；生成历史中的已保存视频优先读取本机文件预览和插入画布，不再因临时下载链接过期而显示预览失败。
- 恢复社区来源内置插件的「开源社区」作者署名，并完善开源许可与上游项目来源说明。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.2.3

- 接入 Seedream 5.5 图片生成能力：支持 1K、1.5K、2K 档位与自定义像素尺寸，支持最多 10 张参考图、文生图与多参考图透明背景（自动使用 PNG）及细粒度图层拆分（画布单次最多保存 99 张拆分图层并保留图层文字识别结果）；预计费用按模型实际像素档位与首张参考图计费规则实时计算。
- 画布视频首尾帧与参考控件优化：连接两张参考图（及支持配音的模型连接一段参考音频）时按连接顺序自动设为首帧与尾帧；生成前实时提示参考素材数量超限、未完成的转换节点或图片引用冲突；视频比例选项统一显示「自适应」，参考素材上传进度改为中文说明，修复独立创作页音频参考卡片文件名不显示、无封面视频节点播放按钮遮挡标题，以及底部模型选择与高级设置弹层同时展开的问题。
- 视频超分与去字幕任务重试及诊断修复：任务经服务端确认为失败后可直接在原节点重新提交，不再误提示「暂勿重复提交」，状态待确认时区分超分与去字幕提示；任务诊断准确记录接口请求耗时与当前执行阶段，清理报错摘要中的多余引号前缀。
- 模型服务与内置插件补充「银盛云枢壹算」品牌图标与平台简介。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

## v2.2.2

- 账户实时余额与在线充值、生成前预计价格显示：账户设置「账号与余额」开放实时人民币余额同步与在线充值，支持微信支付、支付宝与国际银行卡，在系统浏览器完成支付后自动或手动查询入账并更新余额；画布单节点、独立创作页与批量分镜表在生成前统一显示预计费用与区间上限，随参数变更实时刷新。
- DeepSeek Harness 工作台与外部 Agent 协同升级：嵌入模式下点击画布节点「问助手」直接把选区预填到右侧对话且不自动跳转；新增任务等待、原地重做、批量节点配置与读取、一键成片渲染及使用说明；支持生成完自动继续、每轮工具调用步数上限、离开期间完成提示，以及付费生成、原地重做与付费审片的确认卡；右侧面板、分隔线与弹出菜单实时跟随工作区深浅色与画布底色（插件同步升级至 `0.1.1`）。
- 画布视频处理与参考模式体验优化：新增画布视频去字幕处理，并接入服务端动态视频超分模型目录；切换视频模型时按实际能力自动切换全能参考并清理失效首尾帧，隐藏静态素材左侧假输入口并区分上下游创建菜单。
- 长耗时任务与分镜稳定性修复：长耗时与可取回任务按服务端权威状态持续等待；托管媒体失败原样展示服务端具体原因；内置助手超过 8 行分镜自动分批准备，整片提案单批上限扩展至 24 个目标。

注意：部分影音理解、字幕和助手成片排版仍需结合原素材人工核对。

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

- 所有视频渠道统一优先取回上游结果；下载中断或链接失效时刷新原任务链接，BeefTV 官方算力还可切换备用文件，无需重新生成。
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
- 修复 BeefTV 官方算力视频模型被当作文本模型调用而报错的问题；模型很多时设置页和下拉不再卡顿。
- 修复部分 BeefTV 官方算力图片模型因旧协议配置从出图列表消失的问题。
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
- Start with GPT 6 Astra after connecting BeefTV Official Compute, and keep your chosen model when refreshing the catalog.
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

- Restore the audio toggle for BeefTV Official Compute Seedance models so silent video requests explicitly disable audio.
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

- Fix local reference images being rejected before submitting Wan 3.0 video tasks through BeefTV Official Compute.
- Share verified enterprise video contracts across the model catalog, reference validation, and request preparation; preserve explicit protocols for other models.
- Reject unsupported reference types and counts before submission, and retain actionable media guidance in task history.
- Honor installed protocol media declarations and include the shared contracts in container builds.

## v1.6.10

- Check reference-video frame rates on WhatsToken material-conversion routes, including ordinary, fragmented and mixed MP4 files.
- Explain frame-rate, unsupported-codec and asset-access errors with actionable guidance that survives task history reloads.
- Preserve authentication errors and request identifiers when formatting media errors.

## v1.6.9

- Fix built-in BeefTV Official Compute Seedance profiles selecting a package name instead of the installed video provider ID, which caused false "interface not installed" failures before submission.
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

- Restore Seedance image, video and audio references for built-in BeefTV Official Compute models after catalog import and configuration reload.
- Migrate the old built-in zero-reference profile while preserving unrelated custom limits, and align Seedance submission with the Videos API.
- Recognize Seedance capabilities for OpenAI Videos model profiles in both frontend and backend validation.

## v1.6.3

- Preserve explicit first/last-frame roles and adaptive aspect ratios for Seedance 2.5, including official model aliases and BeefTV Official Compute requests.
- Keep reference generation distinct from frame, edit and extension constraints; retain explicitly selected reference and extension modes.
- Add a supported-mode selector to the professional video canvas and explain when output parameters follow input media.
- Explain nested TaskTypeConstraint failures with actionable guidance and retain the same message and diagnostic IDs after task reload.

## v1.6.2

- Retire the unfinished built-in Agent product surface: the canvas dock, creation entry, home capability card, Agent query parameters, Agent settings and the `/agent/*` API are no longer reachable, so partially working Agent flows can no longer be entered by mistake.
- Enforce the retirement at the product boundary: generic task creation, task retry and the task worker refuse `cloud_agent`, `cloud_agent_step` and `agent_memory_compact` work instead of executing it as an ordinary paid text generation, and the periodic Agent memory compaction no longer runs in the background.
- Keep historical Agent runs, profiles, memories and tasks in place with no destructive migration.
- Manual creation and generation keep their existing authorization, quoting, approval, idempotency and cancellation behaviour on the canvas and in the creation workspace; canvas editing and connections, projects, assets, local storage, model channels, the built-in BeefTV Official Compute connection and the v1.6.0 depth workflow are unchanged. The retired Agent approval and memory endpoints are removed together with the rest of `/agent/*`.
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
- Support local and inline reference audio for BeefTV Official Compute and native Ark channels, while retaining provider-specific audio-only rules.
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
- Cover all 42 currently declared BeefTV Official Compute error codes with a shared frontend and backend regression contract.
- Improved the shared model picker with a viewport-safe, internally scrollable layout and consistent single-line model options.
- Removed redundant model icons, secondary descriptions, and stale option backgrounds from model selection UI.
- Restored native right-click paste behavior in canvas prompt editors and added regression coverage.
- Added regression coverage for generation output delivery, model picker overflow, and local generation error handling.
- Added a canonical local app update script to keep one installed BeefTV application instead of accumulating duplicate builds.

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

- Initial public BeefTV snapshot.
- Local-first AI video workspace with image, video, audio, text, asset, canvas, and model-channel workflows.
- BeefTV Official Compute remains a built-in local channel while its model catalog is discovered dynamically.
