package modelcatalog

import (
	"math"
	"strings"

	"infinite-canvas/backend/internal/pricing"
)

// DirectorGuidance 为内置助手与外部 Agent 提供紧凑的导演选模常识，
// 全部由能力目录与实时价表派生，替代把整张原始价格表塞进上下文。
type DirectorGuidance struct {
	BestFor            []string `json:"bestFor,omitempty"`
	CostTier           string   `json:"costTier,omitempty"`
	SampleResolution   string   `json:"sampleResolution,omitempty"`
	RecommendedSkillID string   `json:"recommendedSkillId,omitempty"`
}

// BuildDirectorGuidance 根据模型的真实能力配置、实时价表与模型家族生成紧凑选模元数据。
func BuildDirectorGuidance(item PublicChannelModel) *DirectorGuidance {
	capKind := strings.ToLower(strings.TrimSpace(item.Capability))
	if capKind != "image" && capKind != "video" && capKind != "audio" {
		return nil
	}

	g := &DirectorGuidance{
		CostTier:           deriveCostTier(capKind, item.Pricing, item.VideoPricing),
		SampleResolution:   deriveSampleResolution(capKind, item.CapabilityConfig),
		RecommendedSkillID: deriveRecommendedSkillID(capKind, item.ModelKey, item.DisplayName, item.CapabilityConfig),
		BestFor:            deriveBestForTags(capKind, item.ModelKey, item.DisplayName, item.CapabilityConfig),
	}
	if len(g.BestFor) == 0 && g.CostTier == "" && g.SampleResolution == "" && g.RecommendedSkillID == "" {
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

func deriveRecommendedSkillID(capKind, modelKey, displayName string, capConfig map[string]any) string {
	id := strings.ToLower(strings.TrimSpace(modelKey + " " + displayName))
	switch capKind {
	case "video":
		if isH3Family(id) {
			return "beeftv-h3-prompt"
		}
		if strings.Contains(id, "seedance") {
			return "seedance-clip-writer"
		}
		if strings.Contains(id, "wan3") || strings.Contains(id, "wan-3") {
			return "beeftv-wan3-prompt"
		}
		if strings.Contains(id, "kling-video-v3") || strings.Contains(id, "kling-v3") || strings.Contains(id, "kling-3") {
			return "beeftv-kling3-prompt"
		}
	case "image":
		// 保持短剧参考图主流程默认指向 ai-drama-reference-art（多角色设定/场景定妆），
		// 通用自然语言出图、引号锁字、单轮局部改图与透明底/图层拆分由 beeftv-seedream-prompt 独立承接。
		if imageMaxRefs(capConfig) >= 2 || strings.Contains(id, "seedream") || strings.Contains(id, "gpt-image") || strings.Contains(id, "nano-banana") {
			return "ai-drama-reference-art"
		}
	case "audio":
		if strings.Contains(id, "seed-audio-1.5") || strings.Contains(id, "seed-audio-1-5") {
			return "beeftv-seed-audio-prompt"
		}
	}
	return ""
}

func deriveBestForTags(capKind, modelKey, displayName string, capConfig map[string]any) []string {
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
		if isH3Family(id) {
			add("音画同出")
			add("原生对白与环境音")
		}
		if strings.Contains(id, "seedance") {
			add("写实物理与光影")
			add("多镜连贯运镜")
		}
		if strings.Contains(id, "kling") {
			add("电影动势与大幅动作")
		}
		if strings.Contains(id, "wan") {
			add("日常口播与高性价比")
		}
		if strings.Contains(id, "magi") {
			add("长镜头多机位剧情")
		}
		if strings.Contains(id, "veo") || strings.Contains(id, "sora") {
			add("高写实电影质感")
		}
		if videoSupportsAudio(capConfig) {
			add("支持原生声音")
		}
		if videoSupportsOp(capConfig, "reference_to_video") || videoSupportsOp(capConfig, "ref2v") {
			add("多图参考一致")
		}
		if videoSupportsOp(capConfig, "first_last_frame_to_video") || videoSupportsOp(capConfig, "fl2v") || videoSupportsOp(capConfig, "l2v") || videoMaxImages(capConfig) >= 2 {
			add("首尾帧接镜")
		}
	case "image":
		if strings.Contains(id, "seedream") || strings.Contains(id, "gpt-image") || strings.Contains(id, "nano-banana") {
			add("角色定妆三视图")
			add("多图参考一致")
			add("画内文字较稳")
		}
		if strings.Contains(id, "midjourney") {
			add("氛围概念与风格探索")
		}
		if strings.Contains(id, "flux") {
			add("写实质感与构图")
		}
		if imageMaxRefs(capConfig) >= 2 {
			add("多参考图锁脸")
		}
	case "audio":
		if audioSupportsOp(capConfig, "generate") || strings.Contains(id, "music") || strings.Contains(id, "suno") || strings.Contains(id, "bgm") || strings.Contains(id, "minimax-music") {
			add("情绪背景音乐BGM")
			add("整片配乐")
		} else {
			add("统一音色中文旁白")
			add("可控语速配音")
		}
	}
	return tags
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
	return supported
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
