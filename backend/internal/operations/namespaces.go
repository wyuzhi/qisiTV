package operations

import "strings"

// Namespace 描述一组相关能力的统一命名空间，同时供给内置 Pi 扩展命名空间与外部 MCP 分类发现。
type Namespace struct {
	Name         string   `json:"name"`
	Aliases      []string `json:"aliases,omitempty"`
	Description  string   `json:"description"`
	Instructions string   `json:"instructions,omitempty"`
}

// DefaultNamespaces 返回 BeefTV 统一操作层的 7 个稳定能力命名空间（单一真相来源）。
func DefaultNamespaces() []Namespace {
	return []Namespace{
		{
			Name:         "canvas",
			Aliases:      []string{"画布", "节点", "连线", "视图", "聚焦"},
			Description:  "画布摘要、节点连线、界面视图控制与素材绑定",
			Instructions: "先读 canvas.digest 或已知节点 canvas.nodes.get，仅在需要长正文/完整结构时读 canvas.get；需引导用户看特定节点、跳转时间线播放头或打开面板时用 canvas.ui.control；每次写操作携带预期 revision，外部客户端必须提供稳定 operationId。",
		},
		{
			Name:         "storyboard",
			Aliases:      []string{"分镜", "剧本"},
			Description:  "分镜表准备、首帧/视频草稿与按行增删改",
			Instructions: "新短片优先一次调用 canvas.script.prepare 提交 script 与可选首帧/视频草稿模板；单镜改动用 canvas.script.row.update 自动同步未手改草稿。",
		},
		{
			Name:         "generate",
			Aliases:      []string{"生成", "模型", "任务", "首尾帧"},
			Description:  "模型目录、参数/首尾帧配置、提案提交与任务管理",
			Instructions: "生成前先用 model.catalog 查可用能力，用 canvas.node.configure / canvas.nodes.configure 写参数（支持 videoStartFrameNodeId/videoEndFrameNodeId/videoMiddleFrameNodeId 显式绑定首尾帧或单尾帧 L2V），再经 canvas.generation.propose 冻结报价后提交。",
		},
		{
			Name:         "media",
			Aliases:      []string{"媒体", "审片", "拉片", "反推", "抽帧", "拆图", "拆镜", "分镜拆解", "宫格", "音画分离", "合规标识", "AI标识", "超分", "去字幕", "去水印", "擦除"},
			Description:  "视频事实提取与编译、自动拆镜、抽帧、拆图、音画分离、合规角标、超分、擦除与审片",
			Instructions: "事实提取用 media.analyze_facts / media.compile_facts；本地免费处理用 canvas.video.split_shots / extract_frames / separate_audio / add_label 与 canvas.image.split_grid；云端加工用 canvas.media.upscale / canvas.video.smart_erase；审片先查 media.overview。",
		},
		{
			Name:         "timeline",
			Aliases:      []string{"时间线", "剪辑", "导出", "成片"},
			Description:  "时间线编排、局部刷新、本地渲染与一键成片交付",
			Instructions: "优先一次 canvas.timeline.deliver 保存时间线、发起免费本地渲染并建好自动绑定的成片节点；只重做了单镜且剪辑不变时用 refreshNodeIds 局部刷新。",
		},
		{
			Name:         "library",
			Aliases:      []string{"素材库", "项目", "角色", "主体卡", "场景卡", "道具卡", "风格", "文件"},
			Description:  "素材/主体卡管理、项目检索、创作设定集与本地文档读写导出",
			Instructions: "创建或更新角色/场景/道具设定优先用 asset.entity.upsert（支持直接 placeOnCanvas 放上画布），而非建普通文本节点；已有素材通过 asset.list/asset.get 核对后再绑定到参考节点；长文档用 file.read 分页读取，结构化文字产物可用 file.export 保存下载卡。",
		},
		{
			Name:         "workspace",
			Aliases:      []string{"工作区", "设置", "偏好", "云同步", "同步", "团队空间", "个人空间", "会员", "自动下载", "声音", "提示音", "铃声", "外观", "主题", "代理", "存储", "清理", "缓存", "技能", "插件", "渠道", "联网搜索", "网页", "工作流", "底层接口"},
			Description:  "工作区设置与偏好、本地存储清理、画布云同步与空间管理、联网搜索与网页读取、第三方 API 渠道与协议插件配置、技能与插件市场及底层业务接口",
			Instructions: "查询或修改自动下载、视频默认声音、外观主题、完成提示音与提示音样式、同时生成任务数、云同步并发数、画布交互偏好、默认模型、单画布容量上限或网络代理用 workspace.settings.get / workspace.settings.update；扫描与清理本地缓存、旧导出压缩包与未引用媒体用 workspace.storage.inspect / workspace.storage.cleanup；画布云同步先用 workspace.cloud_sync.status 检查账号连接与当前生效的个人/团队空间（未登录则用 canvas.ui.control(open_settings, account) 引导登录；已登录可用 workspace.cloud_sync.set_space 经确认切换当前空间与算力扣费池，或用 list / push / pull / revisions / restore / remove / purge_trash / preferences 同步画布与偏好，也可用 canvas.ui.control(open_panel, cloud_sync) 弹开云同步窗口）；联网检索用 web.search，读取公开文档链接用 web.fetch；配置第三方 API 先读文档并查 workspace.channel.list / workspace.channel.probe，再用 workspace.channel.upsert；全新私有协议先用 plugin.protocol.inspect 参考官方范本，再用 plugin.protocol.validate / plugin.protocol.try（带样例响应）离线试跑，确认无误后调用 plugin.protocol.install；装市场/GitHub 技能与插件调用 skill.market.install / skill.github.install / plugin.install。",
		},
	}
}

// CategoryForOp 按操作 ID 归入 7 个能力命名空间之一。
func CategoryForOp(id string) string {
	switch {
	case id == "canvas.script.prepare" || strings.HasPrefix(id, "canvas.script."):
		return "storyboard"
	case id == "canvas.node.configure" || id == "canvas.nodes.configure" ||
		id == "model.catalog" || id == "generation.estimate" ||
		strings.HasPrefix(id, "canvas.generation.") || strings.HasPrefix(id, "task."):
		return "generate"
	case id == "canvas.video.extract_frames" || id == "canvas.video.separate_audio" ||
		id == "canvas.video.add_label" || id == "canvas.video.split_shots" ||
		id == "canvas.image.split_grid" ||
		id == "canvas.media.upscale" || id == "canvas.video.smart_erase" ||
		strings.HasPrefix(id, "media."):
		return "media"
	case strings.HasPrefix(id, "canvas.timeline.") || id == "canvas.project.export":
		return "timeline"
	case strings.HasPrefix(id, "asset.") || strings.HasPrefix(id, "project.") ||
		strings.HasPrefix(id, "file.") || strings.HasPrefix(id, "localmount."):
		return "library"
	case strings.HasPrefix(id, "skill.") || strings.HasPrefix(id, "business.") ||
		strings.HasPrefix(id, "conversation.") || strings.HasPrefix(id, "web.") ||
		strings.HasPrefix(id, "workspace.") || strings.HasPrefix(id, "plugin."):
		return "workspace"
	case strings.HasPrefix(id, "canvas.") || id == "agent.guide":
		return "canvas"
	default:
		return "workspace"
	}
}

// CategoryForBusinessPath 按底层业务 REST 路径归入 7 个能力命名空间之一（唯一分类来源）。
func CategoryForBusinessPath(p string) string {
	switch {
	case p == "/resources/merge" || (strings.HasPrefix(p, "/resources/") && (strings.HasSuffix(p, "/frames") || strings.HasSuffix(p, "/separate-audio") || strings.HasSuffix(p, "/crop") || strings.HasSuffix(p, "/trim"))):
		return "media"
	case strings.HasPrefix(p, "/media-upscale") || strings.HasPrefix(p, "/video-subtitle-erase") || strings.HasPrefix(p, "/depth-captures"):
		return "media"
	case strings.HasPrefix(p, "/timeline"):
		return "timeline"
	case strings.HasPrefix(p, "/tasks") || strings.HasPrefix(p, "/creation-runs") || p == "/ai/models":
		return "generate"
	case strings.HasPrefix(p, "/canvas-workflows") || strings.HasPrefix(p, "/canvas-workflow-"):
		return "workspace"
	case strings.HasPrefix(p, "/canvas-projects") || strings.HasPrefix(p, "/canvas-folders"):
		return "canvas"
	case strings.HasPrefix(p, "/assets") || strings.HasPrefix(p, "/asset-folders") || strings.HasPrefix(p, "/resources") ||
		strings.HasPrefix(p, "/local-mounts") ||
		strings.HasPrefix(p, "/projects") || strings.HasPrefix(p, "/project-folders") ||
		strings.HasPrefix(p, "/voice-profiles") ||
		strings.HasPrefix(p, "/creation-conversations"):
		return "library"
	default:
		return "workspace"
	}
}

// IsCoreDirectMCPOp 标出外部 MCP 默认直接暴露的高频核心工具；其余操作与底层业务接口统一经分类发现网关按需调用。
func IsCoreDirectMCPOp(id string) bool {
	switch id {
	case "canvas.digest",
		"canvas.get",
		"canvas.nodes.get",
		"canvas.nodes.create",
		"canvas.node.update",
		"canvas.nodes.configure",
		"canvas.edge.create",
		"canvas.script.prepare",
		"model.catalog",
		"canvas.generation.propose",
		"canvas.generation.submit",
		"task.wait",
		"media.overview",
		"media.inspect",
		"agent.guide":
		return true
	default:
		return false
	}
}
