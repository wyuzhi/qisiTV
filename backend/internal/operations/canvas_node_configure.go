package operations

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"infinite-canvas/backend/internal/canvas/capability"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/providerpreset"
)

func registerCanvasNodeConfigureOps(r *Registry) {
	properties := canvasNodeConfigurePatchProperties()
	params, _ := json.Marshal(map[string]any{"type": "object", "additionalProperties": false,
		"properties": map[string]any{"canvasId": map[string]any{"type": "string"}, "nodeId": map[string]any{"type": "string"},
			"kind": map[string]any{"type": "string", "enum": []string{"image", "video", "audio"}}, "expectedRevision": map[string]any{"type": "integer", "minimum": 1},
			"patch": map[string]any{"type": "object", "minProperties": 1, "additionalProperties": false, "properties": properties}},
		"required": []string{"canvasId", "nodeId", "kind", "expectedRevision", "patch"}})
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.node.configure", Summary: "设置媒体节点的提示词草稿与生成参数；不启动生成", Scope: ScopeCanvas, Params: params, Handler: opCanvasNodeConfigure})
}

// canvasNodeConfigurePatchProperties 是单节点与批量配置共用的可写字段表。
func canvasNodeConfigurePatchProperties() map[string]any {
	properties := map[string]any{}
	for _, kind := range []string{"image", "video", "audio"} {
		descriptor, _ := capability.BuiltinRegistry().Resolve(kind)
		for name, field := range descriptor.PatchFields {
			if name == "title" || name == "content" {
				continue
			}
			property := map[string]any{"type": "string", "description": field.Description}
			switch name {
			case "count":
				property["type"] = "integer"
				property["description"] = "图片生成数量"
			case "generateAudio", "watermark", "transparentBackground", "returnLastFrame", "videoWebSearch", "seedreamWatermark":
				property["enum"] = []string{"true", "false"}
			case "videoScenePreset":
				property["description"] = "场景增强预设 ID（见 scenePresets，none 为原味）"
			case "promptExpansionMode":
				property["type"] = []string{"string", "null"}
				property["enum"] = []any{"balanced", "quality", "fast", "disabled", nil}
				property["description"] = "视频提示词增强（null 清除）"
			case "damageLevel":
				property["type"] = []string{"string", "null"}
				property["enum"] = []any{"light", "medium", "heavy", nil}
				property["description"] = "视频磁带磨损（null 清除）"
			case "seed":
				property["type"] = []string{"integer", "null"}
				property["description"] = "视频随机种子（null 恢复随机）"
			case "videoMiddleFrameTime":
				property["type"] = []string{"number", "null"}
				property["minimum"] = 0
				property["maximum"] = 600
				property["description"] = "中间帧时间秒数（null 清除）"
			case "seedreamOptimize":
				property["enum"] = []string{"standard", "fast"}
				property["description"] = "Seedream 提示词优化"
			case "seedreamOutputFormat":
				property["enum"] = []string{"png", "jpeg", "webp"}
				property["description"] = "Seedream 图片格式"
			case "model":
				property["description"] = "从 model.catalog 选择的完整模型键 channelId::modelKey"
			case "size":
				property["description"] = "图片尺寸或视频画幅比例。视频从 model.catalog 的 capabilityConfig.video.ratios 选择，例如 16:9。视频分辨率使用 vquality"
			case "vquality":
				property["description"] = "视频输出分辨率。从 model.catalog 的 capabilityConfig.video.resolutions 选择，例如 480p、768p、1080p"
			case "seconds":
				property["description"] = "视频输出时长，单位秒。从 model.catalog 的 capabilityConfig.video.duration 选择，以字符串传入"
			case "videoStartFrameNodeId":
				property["description"] = "显式指定首帧参考图片节点 ID（传空字符串清除；与该图片节点连线后生效）"
			case "videoEndFrameNodeId":
				property["description"] = "显式指定尾帧参考图片节点 ID（仅设尾帧可触发 L2V 反向接镜，同时设首尾帧触发 FL2V；传空字符串清除）"
			case "videoMiddleFrameNodeId":
				property["description"] = "显式指定中间关键帧参考图片节点 ID（仅支持中间帧的模型生效；传空字符串清除）"
			}
			properties[name] = property
		}
	}
	return properties
}

func opCanvasNodeConfigure(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string                     `json:"canvasId"`
		NodeID           string                     `json:"nodeId"`
		Kind             string                     `json:"kind"`
		ExpectedRevision int64                      `json:"expectedRevision"`
		Patch            map[string]json.RawMessage `json:"patch"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	if args.CanvasID == "" || args.NodeID == "" || args.ExpectedRevision <= 0 || len(args.Patch) == 0 {
		return nil, InvalidArg("invalid_params", "需要画布、节点、类型、当前版本和参数")
	}
	canvasRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(canvasRaw, &doc); err != nil {
		return nil, AsError(err)
	}
	if revision := canvasRevision(doc); revision != args.ExpectedRevision {
		return nil, Conflict("revision_conflict", "画布已变化，请重新读取", map[string]any{"currentRevision": revision})
	}
	patch, err := prepareCanvasNodeConfigure(ctx, doc, args.NodeID, args.Kind, args.Patch)
	if err != nil {
		return nil, err
	}
	if _, err := ctx.Domain.UpdateUserCanvasNodeFields(ctx.UserID, args.CanvasID, args.NodeID, patch, args.ExpectedRevision); err != nil {
		return nil, mapDomainError(err)
	}
	return canvasWriteResult(ctx, args.CanvasID, func(doc map[string]any) map[string]any {
		out := map[string]any{"canvasId": args.CanvasID, "nodeId": args.NodeID, "node": findDocNode(doc, args.NodeID), "draftConfigured": true}
		if warnings := evaluateConfiguredNodesPromptWarnings(ctx, doc, args.CanvasID, []configuredNodeRef{{NodeID: args.NodeID, Kind: args.Kind}}); len(warnings) > 0 {
			out["promptWarnings"] = warnings
		}
		return out
	})
}

// prepareCanvasNodeConfigure 是单节点与批量配置共用的校验入口：只读文档、返回要写入的
// 规范化 patch，不写画布。批量操作必须先用它校验完全部节点，再统一提交一次。
func prepareCanvasNodeConfigure(ctx *Context, doc map[string]any, nodeID, kind string, raw map[string]json.RawMessage) (map[string]any, error) {
	if nodeID == "" || len(raw) == 0 {
		return nil, InvalidArg("invalid_params", "需要节点、类型和参数")
	}
	if kind != "image" && kind != "video" && kind != "audio" {
		return nil, InvalidArg("unsupported_node_kind", "仅媒体生成节点支持参数配置")
	}
	node := findDocNode(doc, nodeID)
	if node == nil {
		return nil, NotFound("node_not_found", "节点不在当前画布")
	}
	if node["type"] != kind {
		return nil, InvalidArg("node_kind_mismatch", "参数类型与目标节点不一致")
	}
	// 节点上已有的草稿参数先铺底、patch 再覆盖：只改 size 时也要能看出节点是不是正在拆图层。
	base := stringParameters(dependencyMetadata(node))
	patch, err := resolveGenerationDraft(ctx, kind, raw, base)
	if err != nil {
		return nil, err
	}
	if kind == "video" {
		if err := validateVideoFrameNodeBindings(doc, nodeID, patch); err != nil {
			return nil, err
		}
		if newModel, hasModel := patch["model"].(string); hasModel && newModel != "" && newModel != nodeSelectedModel(node) {
			if _, hasExplicitPreset := raw["videoScenePreset"]; !hasExplicitPreset {
				if prev := strings.ToLower(strings.TrimSpace(base["videoScenePreset"])); prev != "" && prev != "none" {
					patch["videoScenePreset"] = "none"
				}
			}
		}
	}
	if _, hasModel := patch["model"]; !hasModel {
		// 只改尺寸这类参数时 patch 里没有 model，用节点当前模型补上再校验，
		// 否则同一份规则只在换模型时才生效。
		if err := validateModelGenerationParameters(ctx.Domain, kind, nodeSelectedModel(node), mergeParameters(base, stringParameters(patch))); err != nil {
			return nil, err
		}
		if kind == "video" {
			if err := validateVideoControlsForModel(ctx.Domain, nodeSelectedModel(node), patch); err != nil {
				return nil, err
			}
		}
	}
	return patch, nil
}

// Single draft validator for a node edit and storyboard production preparation.
// base 是节点上已有的草稿参数（新建节点时为空），校验要看它和 patch 合并后的结果。
func resolveGenerationDraft(ctx *Context, kind string, raw map[string]json.RawMessage, base map[string]string) (map[string]any, error) {
	descriptor, _ := capability.BuiltinRegistry().Resolve(kind)
	patch := map[string]any{}
	for name, value := range raw {
		field, ok := descriptor.PatchFields[name]
		if !ok || name == "title" || name == "content" {
			return nil, InvalidArg("unsupported_field", "该类型不支持参数 "+name)
		}
		trimmedRaw := strings.TrimSpace(string(value))
		if trimmedRaw == "null" && field.Clearable {
			patch[name] = nil
			continue
		}
		if name == "count" {
			var count int
			if err := json.Unmarshal(value, &count); err != nil || count < 1 || count > 8 {
				return nil, InvalidArg("invalid_parameter", "count 必须是 1..8 的整数")
			}
			patch[name] = float64(count)
			continue
		}
		if name == "seed" {
			var seed float64
			if err := json.Unmarshal(value, &seed); err != nil || math.IsNaN(seed) || math.IsInf(seed, 0) || math.Trunc(seed) != seed || math.Abs(seed) > 9007199254740991 {
				return nil, InvalidArg("invalid_parameter", "seed 必须是有效整数或 null")
			}
			patch[name] = seed
			continue
		}
		if name == "videoMiddleFrameTime" {
			var sec float64
			if err := json.Unmarshal(value, &sec); err != nil || math.IsNaN(sec) || math.IsInf(sec, 0) || sec < 0 || sec > 600 {
				return nil, InvalidArg("invalid_parameter", "videoMiddleFrameTime 必须是 0..600 的数字或 null")
			}
			patch[name] = sec
			continue
		}
		var text string
		if trimmedRaw == "null" || json.Unmarshal(value, &text) != nil || len([]rune(text)) > field.MaxRunes {
			return nil, InvalidArg("invalid_parameter", name+" 必须是长度有限的字符串")
		}
		if text == "" && field.Clearable && (name == "promptExpansionMode" || name == "damageLevel") {
			patch[name] = nil
			continue
		}
		if err := validateDraftValue(name, text); err != nil {
			return nil, err
		}
		if name == "videoScenePreset" {
			text = strings.ToLower(strings.TrimSpace(text))
		}
		patch[name] = text
	}
	if selected, exists := patch["model"]; exists {
		choice, err := ctx.Domain.ResolveAssistantGenerationModel(kind, selected.(string))
		if err != nil {
			return nil, mapDomainError(err)
		}
		if choice.KindMismatch {
			return nil, InvalidArg("generation_model_kind_mismatch", "所选模型不支持该媒体类型")
		}
		if choice.ModelKey == "" || choice.Display == "" {
			return nil, PreconditionFailed("generation_model_unavailable", "所选模型当前不可用", nil)
		}
		patch["model"] = choice.ModelKey
		if err := validateModelGenerationParameters(ctx.Domain, kind, choice.ModelKey, mergeParameters(base, stringParameters(patch))); err != nil {
			return nil, err
		}
		if kind == "video" {
			if err := validateVideoControlsForModel(ctx.Domain, choice.ModelKey, patch); err != nil {
				return nil, err
			}
		}
	}
	return patch, nil
}

// validateModelGenerationParameters 用与真实请求同一份型号族规则，在写草稿、
// 准备分镜和提交整片之前拦住模型不接受的尺寸；等上游拒绝时请求已经发出去了。
func validateModelGenerationParameters(domain Domain, kind, modelKey string, params map[string]string) error {
	if kind == "video" {
		return validateVideoResolutionParameter(domain, modelKey, params["vquality"])
	}
	if kind != "image" {
		return nil
	}
	modelName := strings.TrimSpace(modelKey)
	if i := strings.LastIndex(modelName, "::"); i >= 0 {
		modelName = strings.TrimSpace(modelName[i+2:])
	}
	family := providerpreset.SeedreamFamily(modelName)
	if family == "" {
		return nil
	}
	if _, err := providerpreset.ResolveSeedreamSize(family, params["size"], params["seedreamMode"] == "layers"); err != nil {
		return InvalidArg("invalid_parameter", err.Error())
	}
	return nil
}

// validateVideoResolutionParameter 的合法取值来自同一份模型目录，避免助手写入
// 目录里不存在的档位，直到提交生成才被上游拒绝。
func validateVideoResolutionParameter(domain Domain, modelKey, value string) error {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil
	}
	reader, ok := domain.(ModelCatalogReader)
	if !ok || reader == nil {
		return nil
	}
	catalog, err := reader.AgentModelCatalog()
	if err != nil || catalog == nil {
		return nil
	}
	_, model, found := findEstimateModel(catalog, modelKey)
	if !found {
		return nil
	}
	capability := estimateCapability(model.CapabilityConfig)
	if capability == nil || capability.Video == nil || len(capability.Video.Resolutions) == 0 {
		return nil
	}
	// auto/default/medium/high 是自动档位，不参与明确档位校验。
	if modelcatalog.IsAutomaticVideoResolution(value) {
		return nil
	}
	if modelcatalog.VideoResolutionNameRequest(capability.Video, value) != "" {
		return nil
	}
	return InvalidArg("invalid_parameter", "当前模型不支持 "+value+" 分辨率，可选 "+strings.Join(capability.Video.Resolutions, "、"))
}

// validateVideoControlsForModel 按同一份模型目录校验 H3 提示词增强、随机种子、磁带磨损与中间帧时间。
func validateVideoControlsForModel(domain Domain, modelKey string, patch map[string]any) error {
	if strings.TrimSpace(modelKey) == "" || len(patch) == 0 {
		return nil
	}
	reader, ok := domain.(ModelCatalogReader)
	if !ok || reader == nil {
		return nil
	}
	catalog, err := reader.AgentModelCatalog()
	if err != nil || catalog == nil {
		return nil
	}
	_, model, found := findEstimateModel(catalog, modelKey)
	if !found {
		return nil
	}
	capCfg := estimateCapability(model.CapabilityConfig)
	if capCfg == nil || capCfg.Video == nil {
		return nil
	}
	videoCap := capCfg.Video
	if mode, ok := patch["promptExpansionMode"].(string); ok && mode != "" && videoCap.Controls != nil {
		if len(videoCap.Controls.PromptExpansionModes) == 0 {
			return InvalidArg("invalid_parameter", "当前视频模型不支持提示词增强设置")
		}
		if !slices.Contains(videoCap.Controls.PromptExpansionModes, mode) {
			return InvalidArg("invalid_parameter", "当前模型不支持提示词增强档位 "+mode+"，可选 "+strings.Join(videoCap.Controls.PromptExpansionModes, "、"))
		}
	}
	if level, ok := patch["damageLevel"].(string); ok && level != "" && videoCap.Controls != nil {
		if len(videoCap.Controls.DamageLevels) == 0 {
			return InvalidArg("invalid_parameter", "当前视频模型不支持磁带磨损设置")
		}
		if !slices.Contains(videoCap.Controls.DamageLevels, level) {
			return InvalidArg("invalid_parameter", "当前模型不支持磁带磨损档位 "+level+"，可选 "+strings.Join(videoCap.Controls.DamageLevels, "、"))
		}
	}
	if seedVal, exists := patch["seed"]; exists && seedVal != nil && videoCap.Controls != nil {
		if videoCap.Controls.Seed == nil || !*videoCap.Controls.Seed {
			return InvalidArg("invalid_parameter", "当前视频模型不支持随机种子设置")
		}
	}
	if midTime, exists := patch["videoMiddleFrameTime"]; exists && midTime != nil {
		if videoCap.MiddleFrame != nil && !*videoCap.MiddleFrame {
			return InvalidArg("invalid_parameter", "当前视频模型不支持中间关键帧")
		}
	}
	if preset, ok := patch["videoScenePreset"].(string); ok && preset != "" && preset != "none" {
		if len(videoCap.ScenePresets) == 0 {
			return InvalidArg("invalid_parameter", "当前视频模型不支持场景增强设置")
		}
		if !videoCap.SupportsScenePreset(preset) {
			allowed := make([]string, 0, len(videoCap.ScenePresets)+1)
			for _, item := range videoCap.ScenePresets {
				allowed = append(allowed, item.ID)
			}
			allowed = append(allowed, "none")
			return InvalidArg("invalid_parameter", "当前模型不支持场景增强预设 "+preset+"，可选 "+strings.Join(allowed, "、"))
		}
	}
	return nil
}

func stringParameters(values map[string]any) map[string]string {
	params := map[string]string{}
	for key, value := range values {
		if text, ok := value.(string); ok {
			params[key] = text
		}
	}
	return params
}

// mergeParameters 把节点现状和本次 patch 合并，patch 覆盖节点。只传 patch 会漏掉
// 「节点正在拆图层、这次只改尺寸」这类组合。
func mergeParameters(base, patch map[string]string) map[string]string {
	merged := make(map[string]string, len(base)+len(patch))
	for key, value := range base {
		merged[key] = value
	}
	for key, value := range patch {
		merged[key] = value
	}
	return merged
}

func validateDraftValue(name, value string) error {
	invalid := func() error { return InvalidArg("invalid_parameter", name+" 的值无效") }
	switch name {
	case "generateAudio", "watermark", "transparentBackground", "returnLastFrame", "videoWebSearch", "seedreamWatermark":
		if value != "true" && value != "false" {
			return invalid()
		}
	case "promptExpansionMode":
		if !strings.Contains("|balanced|quality|fast|disabled|", "|"+value+"|") {
			return invalid()
		}
	case "damageLevel":
		if !strings.Contains("|light|medium|heavy|", "|"+value+"|") {
			return invalid()
		}
	case "seedreamOptimize":
		if value != "standard" && value != "fast" {
			return invalid()
		}
	case "seedreamOutputFormat":
		if !strings.Contains("|png|jpeg|webp|", "|"+value+"|") {
			return invalid()
		}
	case "seconds", "audioSpeed", "audioPitch", "audioVolume":
		number, err := strconv.ParseFloat(value, 64)
		if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
			return invalid()
		}
		if (name == "seconds" && (number <= 0 || number > 600)) || (name == "audioSpeed" && (number < 0.25 || number > 4)) ||
			(name == "audioPitch" && (number < -12 || number > 12)) || (name == "audioVolume" && (number < 0 || number > 2)) {
			return invalid()
		}
	case "audioFormat":
		if !strings.Contains("|mp3|wav|pcm|flac|aac|opus|ogg|m4a|", "|"+value+"|") {
			return invalid()
		}
	case "videoEditOperation":
		if !strings.Contains("|text_to_video|image_to_video|reference_to_video|extend|inpaint|replace_element|camera_motion|style_transfer|audio_to_video|compare_versions|concat|draft_to_final|", "|"+value+"|") {
			return invalid()
		}
	case "videoScenePreset":
		v := strings.ToLower(strings.TrimSpace(value))
		if v == "" || len(v) > 32 {
			return invalid()
		}
		for _, ch := range v {
			if !((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-') {
				return invalid()
			}
		}
	case "size", "quality", "vquality", "audioVoice":
		if strings.TrimSpace(value) == "" {
			return invalid()
		}
	}
	return nil
}

func validateVideoFrameNodeBindings(doc map[string]any, selfNodeID string, patch map[string]any) error {
	for _, key := range []string{"videoStartFrameNodeId", "videoEndFrameNodeId", "videoMiddleFrameNodeId"} {
		rawVal, exists := patch[key]
		if !exists {
			continue
		}
		refID := strings.TrimSpace(fmt.Sprint(rawVal))
		patch[key] = refID
		if refID == "" {
			continue
		}
		if refID == selfNodeID {
			return InvalidArg("invalid_frame_node", key+" 不能指向视频节点自身")
		}
		refNode := findDocNode(doc, refID)
		if refNode == nil {
			return NotFound("frame_node_not_found", key+" 指向的参考节点不在当前画布: "+refID)
		}
		refType, _ := refNode["type"].(string)
		if refType != "image" && refType != "drawing" {
			return InvalidArg("frame_node_kind_mismatch", key+" 只能绑定图片或绘图节点")
		}
	}
	return nil
}
