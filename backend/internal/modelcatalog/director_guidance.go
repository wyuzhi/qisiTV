package modelcatalog

import (
	"math"
	"strings"

	"infinite-canvas/backend/internal/pricing"
	"infinite-canvas/backend/internal/providerpreset"
)

// DirectorGuidance 为内置助手与外部 Agent 提供紧凑的导演选模画像，
// 全部由能力目录、实时价表与已验证模型特性派生，替代把整张原始价格表塞进上下文。
type DirectorGuidance struct {
	Role               string   `json:"role,omitempty"`
	BestFor            []string `json:"bestFor,omitempty"`
	Cautions           []string `json:"cautions,omitempty"`
	CostTier           string   `json:"costTier,omitempty"`
	SampleResolution   string   `json:"sampleResolution,omitempty"`
	RecommendedSkillID string   `json:"recommendedSkillId,omitempty"`
}

// ModelFamily 返回模型在导演选模与提示词预检中的规范家族标识，作为全仓单一分类真源。
func ModelFamily(capKind, modelKey, displayName string) string {
	id := strings.ToLower(strings.TrimSpace(modelKey + " " + displayName))
	switch strings.ToLower(strings.TrimSpace(capKind)) {
	case "video":
		if isH3Family(id) {
			return "minimax-h3"
		}
		if strings.Contains(id, "seedance") {
			is20 := strings.Contains(id, "2.0") || strings.Contains(id, "2-0")
			switch {
			case strings.Contains(id, "2.5") || strings.Contains(id, "2-5"):
				return "seedance-2.5"
			case is20 && (strings.Contains(id, "mini") || strings.Contains(id, "lite")):
				return "seedance-2.0-mini"
			case is20 && strings.Contains(id, "fast"):
				return "seedance-2.0-fast"
			case is20:
				return "seedance-2.0"
			default:
				return "seedance"
			}
		}
		if strings.Contains(id, "happywan") || strings.Contains(id, "happy-wan") {
			return "happywan"
		}
		if strings.Contains(id, "wan3") || strings.Contains(id, "wan-3") {
			return "wan-3.0"
		}
		if strings.Contains(id, "wan") {
			return "wan"
		}
		if strings.Contains(id, "kling-video-v3") || strings.Contains(id, "kling-v3") || strings.Contains(id, "kling-3") {
			return "kling-3.0"
		}
		if strings.Contains(id, "kling") {
			return "kling"
		}
		if strings.Contains(id, "magi") {
			return "magi-2"
		}
		if strings.Contains(id, "seed-audio-1.5") || strings.Contains(id, "seed-audio-1-5") {
			return "seed-audio-1.5"
		}
		if strings.Contains(id, "veo") || strings.Contains(id, "sora") {
			return "veo"
		}
	case "image":
		if sf := providerpreset.SeedreamFamily(modelKey); sf != "" {
			switch sf {
			case "5.5":
				return "seedream-5.5"
			case "pro", "flash", "lite":
				return "seedream-5.0"
			default:
				return "seedream"
			}
		}
		if strings.Contains(id, "seedream") {
			if strings.Contains(id, "5.5") || strings.Contains(id, "5-5") {
				return "seedream-5.5"
			}
			if strings.Contains(id, "5.0") || strings.Contains(id, "5-0") {
				return "seedream-5.0"
			}
			return "seedream"
		}
		if strings.Contains(id, "gpt-image") || strings.Contains(id, "nano-banana") {
			return "reference-image"
		}
		if strings.Contains(id, "birefnet") || strings.Contains(id, "matting") {
			return "matting"
		}
		if strings.Contains(id, "midjourney") {
			return "midjourney"
		}
		if strings.Contains(id, "flux") {
			return "flux"
		}
	case "audio":
		if strings.Contains(id, "seed-audio-1.5") || strings.Contains(id, "seed-audio-1-5") {
			return "seed-audio-1.5"
		}
	}
	return ""
}

// BuildDirectorGuidance 根据模型的真实能力配置、实时价表与模型家族生成紧凑选模元数据。
func BuildDirectorGuidance(item PublicChannelModel) *DirectorGuidance {
	capKind := strings.ToLower(strings.TrimSpace(item.Capability))
	if capKind != "image" && capKind != "video" && capKind != "audio" {
		return nil
	}

	family := ModelFamily(capKind, item.ModelKey, item.DisplayName)
	g := &DirectorGuidance{
		Role:               deriveRole(capKind, family, item.CapabilityConfig),
		CostTier:           deriveCostTier(capKind, item.Pricing, item.VideoPricing),
		SampleResolution:   deriveSampleResolution(capKind, item.CapabilityConfig),
		RecommendedSkillID: deriveRecommendedSkillID(capKind, family, item.CapabilityConfig),
		BestFor:            deriveBestForTags(capKind, family, item.ModelKey, item.DisplayName, item.CapabilityConfig),
		Cautions:           deriveCautions(capKind, family),
	}
	if g.Role == "" && len(g.BestFor) == 0 && len(g.Cautions) == 0 && g.CostTier == "" && g.SampleResolution == "" && g.RecommendedSkillID == "" {
		return nil
	}
	return g
}

func deriveCostTier(capKind string, table *pricing.Table, legacyVideo map[string]any) string {
	switch capKind {
	case "video":
		rate, ok := representativeVideoPerSecondCNY(table, legacyVideo)
		if !ok {
			return ""
		}
		switch {
		case rate <= 0.18:
			return "budget"
		case rate <= 0.35:
			return "low"
		case rate <= 0.85:
			return "medium"
		default:
			return "high"
		}
	case "image":
		perReq, ok := representativeImagePriceCNY(table)
		if !ok {
			return ""
		}
		switch {
		case perReq <= 0.08:
			return "low"
		case perReq <= 0.30:
			return "medium"
		default:
			return "high"
		}
	case "audio":
		if table == nil {
			return ""
		}
		if table.PerRequest != nil && *table.PerRequest > 0 {
			if *table.PerRequest <= 0.30 {
				return "low"
			}
			if *table.PerRequest <= 1.20 {
				return "medium"
			}
			return "high"
		}
		if table.InputPerMillion != nil && *table.InputPerMillion > 0 {
			return "low"
		}
		return ""
	default:
		return ""
	}
}

func videoResolutionRank(raw string) int {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case lower == "720p" || strings.Contains(lower, "720p"):
		return 1
	case lower == "768p" || strings.Contains(lower, "768p"):
		return 2
	case lower == "default":
		return 3
	case lower == "1080p" || strings.Contains(lower, "1080p"):
		return 4
	default:
		return 10
	}
}

func representativeVideoPerSecondCNY(table *pricing.Table, legacyVideo map[string]any) (float64, bool) {
	if table == nil && len(legacyVideo) > 0 {
		table = pricing.FromVideoQuote(legacyVideo)
	}
	if table == nil {
		return 0, false
	}
	// 按确定性优先级选择常用成片档（720p -> 768p -> default -> 1080p -> 最低正价），消除 Go map 迭代随机性。
	bestRank := math.MaxInt
	bestRate := math.MaxFloat64
	consider := func(res string, rate float64) {
		if rate <= 0 || math.IsNaN(rate) || math.IsInf(rate, 0) {
			return
		}
		rank := videoResolutionRank(res)
		if rank < bestRank || (rank == bestRank && rate < bestRate) {
			bestRank = rank
			bestRate = rate
		}
	}
	for _, row := range table.VideoSeconds {
		consider(row.Resolution, row.Output)
	}
	for key, rate := range table.PerSecond {
		consider(key, rate)
	}
	if bestRate < math.MaxFloat64 {
		return bestRate, true
	}
	return 0, false
}

func representativeImagePriceCNY(table *pricing.Table) (float64, bool) {
	if table == nil {
		return 0, false
	}
	if table.PerRequest != nil && *table.PerRequest > 0 {
		return *table.PerRequest, true
	}
	if table.Image != nil && len(table.Image.Output) > 0 {
		lowest := math.MaxFloat64
		for _, bySize := range table.Image.Output {
			for _, price := range bySize {
				if price > 0 && price < lowest {
					lowest = price
				}
			}
		}
		if lowest < math.MaxFloat64 {
			return lowest, true
		}
	}
	return 0, false
}

func deriveSampleResolution(capKind string, capConfig map[string]any) string {
	if capKind != "video" || capConfig == nil {
		return ""
	}
	videoCfg, ok := capConfig["video"].(map[string]any)
	if !ok {
		return ""
	}
	rawRes, present := videoCfg["resolutions"]
	if !present {
		return ""
	}
	resolutions := stringSliceFromAny(rawRes)
	if len(resolutions) < 2 {
		return ""
	}
	lowTier := ""
	hasHighTier := false
	for _, res := range resolutions {
		lower := strings.ToLower(strings.TrimSpace(res))
		switch lower {
		case "480p":
			lowTier = "480p"
		case "360p", "540p":
			if lowTier == "" {
				lowTier = lower
			}
		case "720p", "768p", "1080p", "2k", "4k":
			hasHighTier = true
		}
	}
	if lowTier != "" && hasHighTier {
		return lowTier
	}
	return ""
}

func isH3Family(id string) bool {
	if strings.Contains(id, "minimax-h3") || strings.Contains(id, "h3-max") || strings.Contains(id, "hailuo") {
		return true
	}
	for _, token := range strings.FieldsFunc(id, func(r rune) bool {
		return (r < 'a' || r > 'z') && (r < '0' || r > '9')
	}) {
		if token == "h3" {
			return true
		}
	}
	return false
}

func deriveRole(capKind, family string, capConfig map[string]any) string {
	switch capKind {
	case "video":
		switch family {
		case "seedance-2.0-mini":
			return "draft"
		case "seedance-2.0-fast", "seedance-2.0", "happywan", "magi-2", "minimax-h3":
			return "primary"
		case "seedance-2.5", "wan-3.0", "veo":
			return "hero"
		case "kling-3.0", "kling", "seed-audio-1.5":
			return "auxiliary"
		case "seedance":
			return "primary"
		case "wan":
			return "auxiliary"
		}
	case "image":
		switch family {
		case "seedream-5.5", "seedream-5.0", "seedream", "reference-image":
			return "primary"
		case "matting", "midjourney", "flux":
			return "auxiliary"
		default:
			if imageMaxRefs(capConfig) >= 2 {
				return "primary"
			}
		}
	case "audio":
		return "auxiliary"
	}
	return ""
}

func deriveRecommendedSkillID(capKind, family string, capConfig map[string]any) string {
	switch capKind {
	case "video":
		switch family {
		case "minimax-h3":
			return "beeftv-h3-prompt"
		case "seedance-2.0-mini", "seedance-2.0-fast", "seedance-2.0", "seedance-2.5", "seedance":
			return "seedance-clip-writer"
		case "wan-3.0":
			return "beeftv-wan3-prompt"
		case "kling-3.0":
			return "beeftv-kling3-prompt"
		case "seed-audio-1.5":
			return "beeftv-seed-audio-prompt"
		}
	case "image":
		// Seedream 系列走 beeftv-seedream-prompt（精准文字、改图、透明底、图层拆分），
		// 其余多图参考模型（如 GPT Image / Nano Banana）默认指向 ai-drama-reference-art。
		if family == "seedream-5.5" || family == "seedream-5.0" || family == "seedream" {
			return "beeftv-seedream-prompt"
		}
		if family != "matting" && (imageMaxRefs(capConfig) >= 2 || family == "reference-image") {
			return "ai-drama-reference-art"
		}
	case "audio":
		if family == "seed-audio-1.5" {
			return "beeftv-seed-audio-prompt"
		}
	}
	return ""
}

func deriveBestForTags(capKind, family, modelKey, displayName string, capConfig map[string]any) []string {
	id := strings.ToLower(strings.TrimSpace(modelKey + " " + displayName))
	tags := []string{}
	add := func(tag string) {
		if tag == "" || len(tags) >= 4 {
			return
		}
		for _, existing := range tags {
			if existing == tag {
				return
			}
		}
		tags = append(tags, tag)
	}

	switch capKind {
	case "video":
		switch family {
		case "seedance-2.0-fast":
			add("中文实拍对白主力")
			if videoSupportsAudio(capConfig) {
				add("零BGM干声与24fps")
			} else {
				add("写实物理与微表情")
			}
		case "seedance-2.0-mini":
			add("低价试片与过场")
			add("快速筛戏")
		case "seedance-2.5":
			add("旗舰长镜与复杂表演")
			add("精确整数秒切镜")
		case "seedance-2.0", "seedance":
			add("写实物理与光影")
			add("多镜连贯运镜")
		case "happywan":
			add("最长45s元素替换与换角")
			add("超长参考视频一镜直出")
		case "wan-3.0":
			add("微距电影质感与汉字稳固")
			add("12s原生双镜对打")
		case "wan":
			add("日常口播与常规镜")
		case "minimax-h3":
			add("短单元音画同出")
			add("原生对白与环境音")
		case "kling-3.0", "kling":
			add("大幅动作与电影动势")
			add("首尾帧精确桥接")
		case "magi-2":
			add("长镜头多机位剧情")
			add("写实与3D动画通吃")
		case "seed-audio-1.5":
			add("30语种短剧出海译配")
			add("保留原声情感节奏")
		case "veo":
			add("高写实电影质感")
		}
		if videoSupportsAudio(capConfig) && family != "seedance-2.0-fast" {
			add("支持原生声音")
		}
		if videoSupportsOp(capConfig, "reference_to_video") || videoSupportsOp(capConfig, "ref2v") {
			add("多图参考一致")
		}
		if videoSupportsOp(capConfig, "first_last_frame_to_video") || videoSupportsOp(capConfig, "fl2v") || videoSupportsOp(capConfig, "l2v") || videoMaxImages(capConfig) >= 2 {
			add("首尾帧接镜")
		}
	case "image":
		switch family {
		case "seedream-5.5":
			add("角色定妆三视图")
			add("原生透明底与layers拆层")
			add("多图参考一致")
			add("画内文字较稳")
		case "seedream-5.0":
			add("角色定妆三视图")
			add("表情打光3D角度微调")
			add("多图参考一致")
			add("画内文字较稳")
		case "reference-image":
			if maskSupported, declared := imageSupportsMask(capConfig); (declared && maskSupported) || (!declared && strings.Contains(id, "gpt-image")) {
				add("蒙版局部换装精修")
			}
			add("角色定妆三视图")
			add("多图参考一致")
			add("画内文字较稳")
		case "seedream":
			add("角色定妆三视图")
			add("多图参考一致")
			add("画内文字较稳")
		case "matting":
			add("真RGBA透明抠图")
			add("人物产品分离换底")
		case "midjourney":
			add("氛围概念与风格探索")
		case "flux":
			add("写实质感与构图")
		}
		if imageMaxRefs(capConfig) >= 2 && family != "matting" {
			add("多参考图锁脸")
		}
	case "audio":
		switch {
		case family == "seed-audio-1.5" && strings.Contains(id, "stem-separation"):
			add("人声/音效/伴奏纯净分轨")
			add("保留原SFX重配音")
		case family == "seed-audio-1.5" && strings.Contains(id, "video-translation"):
			add("30语种短剧出海译配")
			add("保留原声情感节奏")
		case family == "seed-audio-1.5" && strings.Contains(id, "video-dubbing"):
			add("精准贴画拟音配音")
			add("四层声景时间轴")
		case family == "seed-audio-1.5":
			add("多角色广播剧与四层声景")
			add("@音频1-6绑定参考音色")
		case audioSupportsOp(capConfig, "generate") || strings.Contains(id, "music") || strings.Contains(id, "suno") || strings.Contains(id, "bgm") || strings.Contains(id, "minimax-music"):
			add("情绪背景音乐BGM")
			add("整片配乐")
		default:
			add("统一音色中文旁白")
			add("可控语速配音")
		}
	}
	return tags
}

func deriveCautions(capKind, family string) []string {
	switch capKind {
	case "video":
		switch family {
		case "seedance-2.0-mini":
			return []string{
				"细小汉字易漂且情绪偏外放，高光或含字镜升级Fast或Wan3",
				"用镜头序号禁写0s-3s，勿写呼吸叹气动词或字面闪电",
				"参考视频换语种配音前先本地音视频分离喂无声视频，避免沿用原片外语人声",
			}
		case "seedance-2.0-fast", "seedance-2.0":
			return []string{
				"用镜头序号禁写0s-3s，古匾写明从左到右横排",
				"勿写呼吸叹气动词防误配叹息，避免同类道具名词碰撞",
				"复杂动作可先480p试样锁表演再走AI超分2×升1080p省成本；参考视频换语种配音前先本地音视频分离喂无声视频",
			}
		case "seedance-2.5":
			return []string{
				"单价高优先480p试样，表演过关后优先走AI超分2×升1080p省40%-60%成本；无配乐时仍须复查是否混入音乐",
				"分镜仅用整数秒，编辑模式在画布设size=adaptive并配对应videoEditOperation；换语种参考先喂无声视频",
			}
		case "happywan":
			return []string{
				"跨语种配音前先本地音视频分离喂无声视频，避免混入原片外语人声",
				"30-45s单段耗时约10-15分钟，style_transfer 720p约5-8分钟，均建议先480p试样确认构图/画风再用高清或AI超分",
			}
		case "wan-3.0":
			return []string{
				"I2V音轨偏响易削波且悬疑易漏1-2s底音，成片必开响度归一",
				"开口前留0.8s防吞字，勿脱卸贴身小饰品，负向写正文末尾",
			}
		case "minimax-h3":
			return []string{
				"优先英文结构化+原语引号台词，跨高度双动作勿锁低机位",
				"单单元宜≤10s，大批量并发注意自部署通道队列",
			}
		case "kling-3.0":
			return []string{
				"当前BeefTV通道走单镜模式（无multi_prompt参数），严禁把JSON数组塞进prompt，写清连贯单镜与对白",
				"单价较高适合高光动作与首尾帧桥接，全剧文戏慎用",
			}
		case "seed-audio-1.5":
			return []string{
				"视频翻译请留空prompt并设videoEditOperation=video_translation，勿同时填videoTranslationSubtitleText与videoTranslationGlossaries",
			}
		}
	case "image":
		switch family {
		case "seedream-5.0":
			return []string{"画内文字放双引号，原生透明底请改用Seedream 5.5或BiRefNet抠图"}
		case "seedream-5.5":
			return []string{"画内文字放双引号，单轮改图只改一处并写明保持不变区域"}
		case "matting":
			return []string{"输出真Alpha透明PNG，核验透明底以media.overview的hasTransparentPixels为准"}
		}
	case "audio":
		if family == "seed-audio-1.5" {
			return []string{"禁传voice字段，视频配音禁写@视频，不混传参考图与参考音频；强动作音效易盖过人声，建议先分轨或在时间线单叠配音轨"}
		}
	}
	return nil
}

func stringSliceFromAny(raw any) []string {
	switch list := raw.(type) {
	case []string:
		return list
	case []any:
		out := make([]string, 0, len(list))
		for _, item := range list {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}

func videoSupportsAudio(capConfig map[string]any) bool {
	videoCfg, ok := capConfig["video"].(map[string]any)
	if !ok {
		return false
	}
	audioCfg, ok := videoCfg["generateAudio"].(map[string]any)
	if !ok {
		return false
	}
	supported, _ := audioCfg["supported"].(bool)
	defaultOn, _ := audioCfg["default"].(bool)
	return supported || defaultOn
}

func videoSupportsOp(capConfig map[string]any, op string) bool {
	videoCfg, ok := capConfig["video"].(map[string]any)
	if !ok {
		return false
	}
	for _, item := range stringSliceFromAny(videoCfg["operations"]) {
		if strings.EqualFold(item, op) {
			return true
		}
	}
	return false
}

func audioSupportsOp(capConfig map[string]any, op string) bool {
	audioCfg, ok := capConfig["audio"].(map[string]any)
	if !ok {
		return false
	}
	for _, item := range stringSliceFromAny(audioCfg["operations"]) {
		if strings.EqualFold(item, op) {
			return true
		}
	}
	return false
}

func videoMaxImages(capConfig map[string]any) int {
	videoCfg, ok := capConfig["video"].(map[string]any)
	if !ok {
		return 0
	}
	if refs, ok := videoCfg["references"].(map[string]any); ok {
		switch v := refs["maxImages"].(type) {
		case int:
			return v
		case float64:
			return int(v)
		}
	}
	return 0
}

func imageMaxRefs(capConfig map[string]any) int {
	if capConfig == nil {
		return 0
	}
	imgCfg, ok := capConfig["image"].(map[string]any)
	if !ok {
		return 0
	}
	if refs, ok := imgCfg["references"].(map[string]any); ok {
		switch v := refs["maxImages"].(type) {
		case int:
			return v
		case float64:
			return int(v)
		}
	}
	switch v := imgCfg["maxReferenceImages"].(type) {
	case int:
		return v
	case float64:
		return int(v)
	}
	return 0
}

func imageSupportsMask(capConfig map[string]any) (supported bool, declared bool) {
	if capConfig == nil {
		return false, false
	}
	imgCfg, ok := capConfig["image"].(map[string]any)
	if !ok {
		return false, false
	}
	if refs, ok := imgCfg["references"].(map[string]any); ok {
		if v, exists := refs["maskSupported"]; exists {
			b, _ := v.(bool)
			return b, true
		}
	}
	return false, false
}
