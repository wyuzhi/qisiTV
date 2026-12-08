package protocol

import (
	"fmt"
	"strings"
)

// ConsumedInputs summarizes which normalized GenerationRequest fields a
// declarative protocol actually reads in its create / variables / agent
// templates. Derived statically from the executable manifest so UI capability
// intersection, pre-submit silent-drop guards, and CI checks share one truth.
type ConsumedInputs struct {
	Model                 bool `json:"model,omitempty"`
	Prompt                bool `json:"prompt,omitempty"`
	Messages              bool `json:"messages,omitempty"`
	Instructions          bool `json:"instructions,omitempty"`
	Images                bool `json:"images,omitempty"`
	MultiImage            bool `json:"multiImage,omitempty"`
	ImageRoles            bool `json:"imageRoles,omitempty"`
	FirstFrame            bool `json:"firstFrame,omitempty"`
	LastFrame             bool `json:"lastFrame,omitempty"`
	MiddleFrame           bool `json:"middleFrame,omitempty"`
	Mask                  bool `json:"mask,omitempty"`
	Videos                bool `json:"videos,omitempty"`
	Audios                bool `json:"audios,omitempty"`
	Duration              bool `json:"duration,omitempty"`
	AspectRatio           bool `json:"aspectRatio,omitempty"`
	Resolution            bool `json:"resolution,omitempty"`
	GenerateAudio         bool `json:"generateAudio,omitempty"`
	Watermark             bool `json:"watermark,omitempty"`
	ImageCount            bool `json:"imageCount,omitempty"`
	Quality               bool `json:"quality,omitempty"`
	OutputFormat          bool `json:"outputFormat,omitempty"`
	TransparentBackground bool `json:"transparentBackground,omitempty"`
	Draft                 bool `json:"draft,omitempty"`
	ReturnLastFrame       bool `json:"returnLastFrame,omitempty"`
	WebSearch             bool `json:"webSearch,omitempty"`
	DynamicBody           bool `json:"dynamicBody,omitempty"`
}

// MaxNonMaskImageSlots returns the maximum number of non-mask images the
// declarative template can wire into the upstream payload: 0 when images are
// unused, -1 when an unbounded image list is emitted, 2/3 when dedicated frame
// slots exist without a general list, and 1 for single-image templates.
func (c ConsumedInputs) MaxNonMaskImageSlots() int {
	if !c.Images {
		return 0
	}
	if c.MultiImage {
		return -1
	}
	if c.FirstFrame && c.LastFrame {
		if c.MiddleFrame {
			return 3
		}
		return 2
	}
	return 1
}

// AnalyzeProviderConsumedInputs inspects a declarative ManifestProvider's
// executable create / variables / agent templates and returns the fields it
// actually consumes. Returns nil for JS module providers whose wire logic lives
// outside declarative JSON templates.
func AnalyzeProviderConsumedInputs(provider ManifestProvider) *ConsumedInputs {
	if strings.TrimSpace(provider.Module) != "" {
		return nil
	}
	analyzer := &consumedInputAnalyzer{
		providerID: strings.TrimSpace(provider.ID),
		varKinds:   make(map[string]string, len(provider.Variables)),
	}
	for _, variable := range provider.Variables {
		name := strings.TrimSpace(variable.Name)
		if name == "" {
			continue
		}
		analyzer.walkValue(variable.Value, nil, false, false)
		if kind := analyzer.inferMediaListKind(variable.Value, nil); kind != "" {
			analyzer.varKinds[name] = kind
		}
	}
	analyzer.walkOperation(provider.Create)
	if provider.Agent != nil {
		analyzer.walkOperation(*provider.Agent)
	}
	// Video protocols that branch on reference_image vs frame mode (e.g. fl2va)
	// handle first/last frame transitions even without literal "first_frame" / "last_frame" checks.
	if containsCapability(provider.Capabilities, CapabilityVideo) {
		if analyzer.result.ImageRoles && analyzer.matchedReferenceRole && analyzer.result.MultiImage && !analyzer.matchedFirstFrame && !analyzer.matchedLastFrame {
			analyzer.result.FirstFrame = true
			analyzer.result.LastFrame = true
		}
		// Start/end video protocols (e.g. ll2-vidu-video) may route on last_frame
		// without literally comparing "first_frame"; supporting last_frame implies
		// first_frame is also honored as the start image.
		if analyzer.matchedLastFrame && analyzer.result.Images {
			analyzer.result.FirstFrame = true
		}
		// JSON video bodies go through ApplySeedanceBodyFields, which forwards
		// draft / draft_task_id / return_last_frame on the wire; multipart video
		// templates (such as openai-videos) cannot carry those JSON fields.
		if !isMultipartOperation(provider.Create) {
			analyzer.result.Draft = true
			analyzer.result.ReturnLastFrame = true
		}
	}
	if analyzer.emittedImageRole {
		analyzer.result.ImageRoles = true
		analyzer.result.FirstFrame = true
		analyzer.result.LastFrame = true
	}
	// manifestRequestValues embeds request.Images (image_url), request.Videos
	// (video_url), and request.Audios (audio_url) into request.messages. Text
	// protocols that forward request.messages intact (directly or via $filter,
	// without $map-projecting message.content into text-only parts) therefore
	// consume multimodal references on the wire.
	if containsCapability(provider.Capabilities, CapabilityText) && analyzer.result.Messages && !analyzer.mappedMessages {
		analyzer.result.Images = true
		analyzer.result.MultiImage = true
		analyzer.result.Videos = true
		analyzer.result.Audios = true
	}
	return &analyzer.result
}

func isMultipartOperation(op ManifestOperation) bool {
	return strings.EqualFold(strings.TrimSpace(op.ContentType), "multipart/form-data")
}

// OperationReferencesTaskID reports whether an operation (typically poll or
// cancel) references taskId in its path, pathTemplate, headers, query, body, or
// fields.
func OperationReferencesTaskID(op *ManifestOperation) bool {
	if op == nil {
		return false
	}
	if strings.Contains(op.Path, "{{taskId}}") {
		return true
	}
	for _, value := range op.Fields {
		if fieldExpressionReferencesTaskID(value) {
			return true
		}
	}
	if valueReferencesTaskID(op.PathTemplate) || valueReferencesTaskID(op.Body) {
		return true
	}
	for _, value := range op.Headers {
		if valueReferencesTaskID(value) {
			return true
		}
	}
	for _, value := range op.Query {
		if valueReferencesTaskID(value) {
			return true
		}
	}
	return false
}

func fieldExpressionReferencesTaskID(raw string) bool {
	if strings.Contains(raw, "{{taskId}}") || strings.Contains(raw, "${taskId}") {
		return true
	}
	base := strings.TrimSpace(strings.Split(raw, "|")[0])
	return base == "taskId"
}

// ValidateConsumedRequestInputs prevents declarative protocols from silently
// dropping explicit high-intent user inputs (reference videos/audios, inpaint
// masks, extra images, unsupported operations, or explicit frame roles) when
// the selected template never reads them.
func ValidateConsumedRequestInputs(meta Metadata, req GenerationRequest) error {
	consumed := meta.ConsumedInputs
	if consumed == nil || meta.Execution == ExecutionModule {
		return nil
	}
	label := strings.TrimSpace(meta.Name)
	if label == "" {
		label = strings.TrimSpace(meta.ID)
	}
	draftTaskID, _ := req.Extra["draft_task_id"].(string)
	hasDraftTaskID := strings.TrimSpace(draftTaskID) != ""
	isDraftUpgrade := req.Operation == "draft_to_final" || hasDraftTaskID
	draftRequested, _ := req.Extra["draft"].(bool)
	if (isDraftUpgrade || draftRequested) && !consumed.Draft {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持样片草稿或草稿转成片，请关闭样片模式或切换支持的协议", label)}
	}
	if req.Operation == "draft_to_final" && !hasDraftTaskID {
		return ValidationError{Message: "草稿转成片缺少原草稿任务 ID，请从样片节点重新发起"}
	}
	if returnLastFrame, _ := req.Extra["return_last_frame"].(bool); returnLastFrame && !consumed.ReturnLastFrame {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持返回尾帧，请关闭尾帧返回或切换支持的协议", label)}
	}
	if webSearch, _ := req.Extra["webSearch"].(bool); webSearch && !consumed.WebSearch {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持联网搜索，请关闭联网搜索或切换支持的协议", label)}
	}
	if isDraftUpgrade {
		return nil
	}
	if len(req.Videos) > 0 && !consumed.Videos {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持参考视频输入，请移除参考视频或切换支持参考视频的协议", label)}
	}
	if len(req.Audios) > 0 && !consumed.Audios {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持参考音频输入，请移除参考音频或切换支持参考音频的协议", label)}
	}
	isImage := req.Capability == CapabilityImage || (req.Capability == "" && containsCapability(meta.Categories, CapabilityImage))
	isVideo := req.Capability == CapabilityVideo || (req.Capability == "" && containsCapability(meta.Categories, CapabilityVideo))
	nonMaskImages := 0
	for _, image := range req.Images {
		if strings.EqualFold(strings.TrimSpace(image.Role), "mask") {
			if isImage && !consumed.Mask {
				return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持局部重绘蒙版，请移除蒙版或切换支持蒙版的图片协议", label)}
			}
			continue
		}
		nonMaskImages++
	}
	if maxSlots := consumed.MaxNonMaskImageSlots(); maxSlots == 0 && nonMaskImages > 0 {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持图片输入，请移除参考图或切换支持图片输入的协议", label)}
	} else if maxSlots > 0 && nonMaskImages > maxSlots {
		return ValidationError{Message: fmt.Sprintf("当前协议（%s）最多支持 %d 张图片输入，请减少图片数量或切换支持多图的协议", label, maxSlots)}
	}
	if isVideo {
		switch req.Operation {
		case "inpaint", "extend", "replace_element", "style_transfer":
			if !consumed.Videos {
				return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持视频编辑或续写模式，请切换支持参考视频的协议", label)}
			}
			if len(req.Videos) == 0 {
				return ValidationError{Message: "视频编辑或续写模式需要连接参考视频，请添加参考视频或切回文生/图生模式"}
			}
		case "audio_to_video":
			if !consumed.Audios {
				return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持音频驱动模式，请切换支持参考音频的协议", label)}
			}
			if len(req.Audios) == 0 {
				return ValidationError{Message: "音频驱动模式需要连接参考音频，请添加参考音频或切回文生/图生模式"}
			}
		}
		if nonMaskImages == 0 {
			return nil
		}
		inferred, _ := req.Extra["inferredFrameRoles"].(bool)
		explicitStart, _ := req.Extra["explicitStartFrame"].(bool)
		explicitEnd, _ := req.Extra["explicitEndFrame"].(bool)
		explicitMiddle, _ := req.Extra["explicitMiddleFrame"].(bool)
		hasLastFrame := explicitEnd
		hasMiddleFrame := explicitMiddle
		for _, image := range req.Images {
			switch strings.ToLower(strings.TrimSpace(image.Role)) {
			case "last_frame":
				if !inferred {
					hasLastFrame = true
				}
			case "middle_frame":
				hasMiddleFrame = true
			}
		}
		if hasMiddleFrame && !consumed.MiddleFrame {
			return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持中间帧设置，请取消中间帧或切换支持中间帧的视频协议", label)}
		}
		if hasLastFrame && !consumed.LastFrame {
			return ValidationError{Message: fmt.Sprintf("当前协议（%s）不支持尾帧角色设置，请取消尾帧设置或切换支持首尾帧的视频协议（如 volcengine-ark-seedance、openai-videos-media-json）", label)}
		}
		if explicitStart && nonMaskImages > 1 && !consumed.FirstFrame {
			return ValidationError{Message: fmt.Sprintf("当前协议（%s）只按连线顺序发送图片、不区分首帧角色，多图时无法保证首帧生效；请切换支持首尾帧的视频协议", label)}
		}
	}
	return nil
}

type consumedInputAnalyzer struct {
	providerID           string
	varKinds             map[string]string
	result               ConsumedInputs
	emittedImageRole     bool
	matchedFirstFrame    bool
	matchedLastFrame     bool
	matchedReferenceRole bool
	mappedMessages       bool
}

func (a *consumedInputAnalyzer) walkOperation(op ManifestOperation) {
	a.scanTemplateString(op.Path)
	a.walkValue(op.PathTemplate, nil, false, false)
	a.walkValue(op.ContentTypeTemplate, nil, false, false)
	a.walkValue(op.Body, nil, false, false)
	for _, value := range op.Headers {
		a.walkValue(value, nil, false, false)
	}
	for _, value := range op.Query {
		a.walkValue(value, nil, false, false)
	}
	for _, value := range op.Fields {
		a.scanTemplateString(value)
		a.scanFieldExpression(value)
	}
	for _, file := range op.Files {
		if a.inferMediaListKind(file.Source, nil) == "images" && !isSingleItemExpr(file.Source) {
			a.result.MultiImage = true
		}
		a.walkValue(file.Source, nil, false, false)
		a.walkValue(file.Filename, nil, false, false)
		a.walkValue(file.MIMEType, nil, false, false)
	}
}

func isSingleItemExpr(expr any) bool {
	obj, ok := expr.(map[string]any)
	if !ok || len(obj) != 1 {
		return false
	}
	for op, operand := range obj {
		switch op {
		case "$first", "$last", "$at":
			return true
		case "$omitEmpty":
			return isSingleItemExpr(operand)
		case "$coalesce", "$default":
			items, ok := operand.([]any)
			if !ok || len(items) == 0 {
				return false
			}
			for _, item := range items {
				if !isSingleItemExpr(item) {
					return false
				}
			}
			return true
		}
	}
	return false
}

func (a *consumedInputAnalyzer) scanFieldExpression(raw string) {
	base := strings.TrimSpace(strings.Split(raw, "|")[0])
	if !strings.HasPrefix(base, "request.") {
		return
	}
	a.recordRef(base, nil, false, false)
	if strings.HasPrefix(base, "request.images.") {
		rest := strings.TrimPrefix(base, "request.images.")
		if idx := strings.SplitN(rest, ".", 2)[0]; idx != "" && idx != "0" {
			a.result.MultiImage = true
		}
	}
}

func (a *consumedInputAnalyzer) scanTemplateString(raw string) {
	if strings.Contains(raw, "{{model}}") || strings.Contains(raw, "{{request.model}}") {
		a.result.Model = true
	}
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "${") && strings.HasSuffix(trimmed, "}") {
		a.recordRef(strings.TrimSpace(trimmed[2:len(trimmed)-1]), nil, false, false)
	}
}

func (a *consumedInputAnalyzer) walkValue(value any, scope map[string]string, singleSelect bool, inComparison bool) {
	switch typed := value.(type) {
	case nil, bool, float64, float32, int, int64:
		return
	case string:
		a.scanTemplateString(typed)
		return
	case []any:
		for _, item := range typed {
			a.walkValue(item, scope, singleSelect, inComparison)
		}
		return
	case map[string]any:
		if len(typed) == 1 {
			for op, operand := range typed {
				if strings.HasPrefix(op, "$") {
					a.walkOperator(op, operand, scope, singleSelect, inComparison)
					return
				}
			}
		}
		for _, item := range typed {
			a.walkValue(item, scope, false, false)
		}
	}
}

func (a *consumedInputAnalyzer) walkOperator(op string, operand any, scope map[string]string, singleSelect bool, inComparison bool) {
	switch op {
	case "$literal":
		return
	case "$ref":
		if path, ok := operand.(string); ok {
			a.recordRef(strings.TrimSpace(path), scope, singleSelect, inComparison)
		}
		return
	case "$first", "$last":
		a.walkValue(operand, scope, true, inComparison)
		return
	case "$at":
		if items, ok := operand.([]any); ok && len(items) > 0 {
			a.walkValue(items[0], scope, true, inComparison)
			for _, rest := range items[1:] {
				a.walkValue(rest, scope, false, inComparison)
			}
		}
		return
	case "$len":
		a.walkValue(operand, scope, true, true)
		return
	case "$eq":
		if items, ok := operand.([]any); ok && len(items) == 2 {
			a.checkRoleEquality(items[0], items[1], scope)
			a.checkRoleEquality(items[1], items[0], scope)
			a.walkValue(items[0], scope, singleSelect, true)
			a.walkValue(items[1], scope, singleSelect, true)
			return
		}
	case "$in":
		if items, ok := operand.([]any); ok && len(items) == 2 {
			a.checkRoleMembership(items[0], items[1], scope)
			a.walkValue(items[0], scope, singleSelect, true)
			a.walkValue(items[1], scope, singleSelect, true)
			return
		}
	case "$ne":
		if items, ok := operand.([]any); ok {
			for _, item := range items {
				a.walkValue(item, scope, singleSelect, true)
			}
			return
		}
	case "$map", "$filter", "$flatMap":
		if obj, ok := operand.(map[string]any); ok {
			from := obj["from"]
			kind := a.inferMediaListKind(from, scope)
			if kind == "images" && op != "$filter" && !singleSelect {
				a.result.MultiImage = true
			}
			if kind == "messages" && op != "$filter" {
				a.mappedMessages = true
			}
			a.walkValue(from, scope, singleSelect, inComparison)
			childScope := cloneStringMap(scope)
			if kind != "" {
				alias, _ := obj["as"].(string)
				alias = strings.TrimSpace(alias)
				if alias == "" {
					alias = "item"
				}
				childScope[alias] = kind
			}
			if op == "$filter" {
				a.walkValue(obj["where"], childScope, false, true)
			} else {
				a.walkValue(obj["in"], childScope, false, false)
			}
			return
		}
	case "$indexObject":
		if obj, ok := operand.(map[string]any); ok {
			from := obj["from"]
			kind := a.inferMediaListKind(from, scope)
			if kind == "images" && !singleSelect {
				a.result.MultiImage = true
			}
			a.walkValue(from, scope, singleSelect, inComparison)
			childScope := cloneStringMap(scope)
			if kind != "" {
				alias, _ := obj["as"].(string)
				alias = strings.TrimSpace(alias)
				if alias == "" {
					alias = "item"
				}
				childScope[alias] = kind
			}
			a.walkValue(obj["value"], childScope, false, false)
			return
		}
	case "$if":
		if obj, ok := operand.(map[string]any); ok {
			a.walkValue(obj["condition"], scope, false, true)
			a.walkValue(obj["then"], scope, singleSelect, inComparison)
			a.walkValue(obj["else"], scope, singleSelect, inComparison)
			return
		}
	case "$switch":
		if obj, ok := operand.(map[string]any); ok {
			if cases, ok := obj["cases"].([]any); ok {
				for _, raw := range cases {
					if item, ok := raw.(map[string]any); ok {
						a.walkValue(item["when"], scope, false, true)
						a.walkValue(item["then"], scope, singleSelect, inComparison)
					}
				}
			}
			a.walkValue(obj["default"], scope, singleSelect, inComparison)
			return
		}
	}
	a.walkValue(operand, scope, singleSelect, inComparison)
}

func (a *consumedInputAnalyzer) recordRef(path string, scope map[string]string, singleSelect bool, inComparison bool) {
	if path == "" {
		return
	}
	switch {
	case path == "request.model":
		a.result.Model = true
	case path == "request.prompt":
		a.result.Prompt = true
	case path == "request.messages" || strings.HasPrefix(path, "request.messages."):
		a.result.Messages = true
	case path == "request.instructions":
		a.result.Instructions = true
	case path == "request.images" || strings.HasPrefix(path, "request.images."):
		a.result.Images = true
	case path == "request.inputs" || strings.HasPrefix(path, "request.inputs."):
		a.result.Images = true
	case path == "request.videos" || strings.HasPrefix(path, "request.videos."):
		a.result.Videos = true
	case path == "request.audios" || strings.HasPrefix(path, "request.audios."):
		a.result.Audios = true
	case path == "request.duration" || path == "request.output.duration" || path == "request.extra.videoSeconds":
		a.result.Duration = true
	case path == "request.aspectRatio" || path == "request.output.aspectRatio" || path == "request.extra.aspectRatio":
		a.result.AspectRatio = true
	case path == "request.resolution" || path == "request.output.resolution":
		a.result.Resolution = true
	case path == "request.generateAudio" || path == "request.output.generateAudio" || path == "request.extra.generateAudio":
		a.result.GenerateAudio = true
	case path == "request.watermark" || path == "request.output.watermark" || path == "request.output.options.watermark":
		a.result.Watermark = true
	case path == "request.imageCount" || path == "request.output.count" || path == "request.extra.count" || path == "request.output.options.maxImages" || path == "request.extra.sequential_image_generation_max":
		a.result.ImageCount = true
	case path == "request.quality" || path == "request.output.quality":
		a.result.Quality = true
	case path == "request.output.format" || path == "request.output.options.format" || path == "request.output.options.output_format":
		a.result.OutputFormat = true
	case path == "request.output.options.transparent" || path == "request.extra.transparentBackground":
		a.result.TransparentBackground = true
	case path == "request.extra.draft" || path == "request.extra.draft_task_id":
		a.result.Draft = true
	case path == "request.extra.return_last_frame":
		a.result.ReturnLastFrame = true
	case path == "request.extra.webSearch" || path == "request.extra.tools":
		a.result.WebSearch = true
	case strings.HasPrefix(path, "request.providerOptions."):
		if strings.HasSuffix(path, ".body") || strings.HasSuffix(path, ".extra_body") {
			a.result.DynamicBody = true
		}
		if strings.HasSuffix(path, ".output_format") {
			a.result.OutputFormat = true
		}
		if strings.HasSuffix(path, ".watermark") {
			a.result.Watermark = true
		}
	case strings.HasPrefix(path, "vars."):
		varName := strings.TrimPrefix(path, "vars.")
		if dot := strings.IndexByte(varName, '.'); dot >= 0 {
			varName = varName[:dot]
		}
		if a.varKinds[varName] == "images" && !singleSelect && !inComparison {
			a.result.MultiImage = true
		}
	default:
		if !inComparison && a.isImageRoleRefPath(path, scope) {
			a.emittedImageRole = true
		}
	}
}

func (a *consumedInputAnalyzer) checkRoleEquality(candidate any, literal any, scope map[string]string) {
	if !a.isImageRoleExpr(candidate, scope) {
		return
	}
	if role, ok := literal.(string); ok {
		a.recordMatchedRole(role)
	}
}

func (a *consumedInputAnalyzer) checkRoleMembership(candidate any, list any, scope map[string]string) {
	if !a.isImageRoleExpr(candidate, scope) {
		return
	}
	items, ok := list.([]any)
	if !ok {
		return
	}
	for _, item := range items {
		if role, ok := item.(string); ok {
			a.recordMatchedRole(role)
		}
	}
}

func (a *consumedInputAnalyzer) recordMatchedRole(role string) {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "first_frame":
		a.result.ImageRoles = true
		a.result.FirstFrame = true
		a.matchedFirstFrame = true
	case "last_frame":
		a.result.ImageRoles = true
		a.result.LastFrame = true
		a.matchedLastFrame = true
	case "middle_frame":
		a.result.ImageRoles = true
		a.result.MiddleFrame = true
	case "mask":
		a.result.ImageRoles = true
		a.result.Mask = true
	case "reference_image", "subject_reference", "style_reference":
		a.result.ImageRoles = true
		a.matchedReferenceRole = true
	}
}

func (a *consumedInputAnalyzer) isImageRoleExpr(expr any, scope map[string]string) bool {
	obj, ok := expr.(map[string]any)
	if !ok || len(obj) != 1 {
		return false
	}
	if raw, ok := obj["$ref"].(string); ok {
		return a.isImageRoleRefPath(strings.TrimSpace(raw), scope)
	}
	if inner, ok := obj["$lower"]; ok {
		return a.isImageRoleExpr(inner, scope)
	}
	if inner, ok := obj["$trim"]; ok {
		return a.isImageRoleExpr(inner, scope)
	}
	return false
}

func (a *consumedInputAnalyzer) isImageRoleRefPath(path string, scope map[string]string) bool {
	if !strings.HasSuffix(path, ".role") {
		return false
	}
	alias := strings.TrimSuffix(path, ".role")
	return scope != nil && scope[alias] == "images"
}

func (a *consumedInputAnalyzer) inferMediaListKind(expr any, scope map[string]string) string {
	obj, ok := expr.(map[string]any)
	if !ok || len(obj) != 1 {
		return ""
	}
	for op, operand := range obj {
		switch op {
		case "$ref":
			path, _ := operand.(string)
			path = strings.TrimSpace(path)
			switch {
			case path == "request.images" || path == "request.inputs":
				return "images"
			case path == "request.videos":
				return "videos"
			case path == "request.audios":
				return "audios"
			case path == "request.messages":
				return "messages"
			case strings.HasPrefix(path, "vars."):
				name := strings.TrimPrefix(path, "vars.")
				return a.varKinds[name]
			}
		case "$sortByOrder", "$omitEmpty":
			return a.inferMediaListKind(operand, scope)
		case "$filter", "$map", "$flatMap":
			if inner, ok := operand.(map[string]any); ok {
				return a.inferMediaListKind(inner["from"], scope)
			}
		case "$concatArrays", "$coalesce", "$default":
			if items, ok := operand.([]any); ok {
				for _, item := range items {
					if kind := a.inferMediaListKind(item, scope); kind != "" {
						return kind
					}
				}
			}
		case "$if":
			if inner, ok := operand.(map[string]any); ok {
				if kind := a.inferMediaListKind(inner["then"], scope); kind != "" {
					return kind
				}
				return a.inferMediaListKind(inner["else"], scope)
			}
		case "$switch":
			if inner, ok := operand.(map[string]any); ok {
				if cases, ok := inner["cases"].([]any); ok {
					for _, raw := range cases {
						if item, ok := raw.(map[string]any); ok {
							if kind := a.inferMediaListKind(item["then"], scope); kind != "" {
								return kind
							}
						}
					}
				}
				return a.inferMediaListKind(inner["default"], scope)
			}
		}
	}
	return ""
}

func valueReferencesTaskID(value any) bool {
	switch typed := value.(type) {
	case string:
		return strings.Contains(typed, "{{taskId}}") || strings.Contains(typed, "${taskId}")
	case []any:
		for _, item := range typed {
			if valueReferencesTaskID(item) {
				return true
			}
		}
	case map[string]any:
		if raw, ok := typed["$ref"].(string); ok && strings.TrimSpace(raw) == "taskId" {
			return true
		}
		for _, item := range typed {
			if valueReferencesTaskID(item) {
				return true
			}
		}
	}
	return false
}

func cloneStringMap(source map[string]string) map[string]string {
	cloned := make(map[string]string, len(source)+1)
	for k, v := range source {
		cloned[k] = v
	}
	return cloned
}
