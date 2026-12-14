package generation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strings"
	"time"

	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/protocol"
)

func FinishProtocolResult(ctx context.Context, config Config, mode string, taskID string, result *protocol.Result, pollPolicy VideoPollPolicy) (map[string]interface{}, error) {
	return finishProtocolResult(ctx, config, mode, taskID, result, pollPolicy, nil)
}

func finishProtocolResult(ctx context.Context, config Config, mode string, taskID string, result *protocol.Result, pollPolicy VideoPollPolicy, renew func(context.Context, int) (VideoResultSource, error)) (map[string]interface{}, error) {
	if mode == "video" {
		pollPolicy = videoPollPolicyForConfig(ctx, config, pollPolicy)
	}
	if result == nil {
		return nil, errors.New("声明式协议已完成但没有返回结果")
	}
	if mode == "text" {
		output := map[string]interface{}{"mode": "text", "text": result.Text}
		if strings.TrimSpace(result.Reasoning) != "" {
			output["reasoning"] = result.Reasoning
		}
		return output, nil
	}
	var references []protocol.MediaReference
	switch mode {
	case "image":
		references = result.Images
	case "video":
		references = result.Videos
	case "audio":
		references = result.Audios
	default:
		return nil, fmt.Errorf("声明式协议不支持生成模式 %s", mode)
	}
	if len(references) == 0 {
		return nil, errors.New("声明式协议已完成但没有返回媒体地址")
	}
	items := make([]interface{}, 0, len(references))
	for index, reference := range references {
		if mode == "image" && !reference.Ephemeral && strings.TrimSpace(reference.DataURL) == "" && strings.TrimSpace(reference.URL) != "" {
			value := strings.TrimSpace(reference.URL)
			if _, err := outbound.ValidateOutboundURL(value); err != nil {
				return nil, err
			}
			// Generation is complete. Persist its artifact before the existing
			// delivery worker downloads it; a slow GET must not fail a paid create.
			items = append(items, map[string]interface{}{"url": value, "mimeType": reference.MIMEType})
			continue
		}
		if mode == "video" {
			var resolve videoResultResolver
			if renew != nil {
				resolve = func(ctx context.Context) (VideoResultSource, error) { return renew(ctx, index) }
			}
			identitySuffix := "video"
			if index > 0 {
				identitySuffix = fmt.Sprintf("video:%d", index)
			}
			item, dlErr := downloadVideoArtifactMap(ctx, config, taskID, pollPolicy, VideoResultSource{URL: defaultString(reference.DataURL, reference.URL)}, resolve, identitySuffix)
			if dlErr != nil {
				return nil, dlErr
			}
			if lastFrameURL, ok := reference.Metadata["last_frame_url"].(string); ok && strings.TrimSpace(lastFrameURL) != "" {
				attachOptionalProviderLastFrame(ctx, config, item, lastFrameURL, true)
			}
			items = append(items, item)
			continue
		}
		data, mimeType, err := ProtocolMediaBytes(ctx, config, reference)
		if err != nil {
			return nil, err
		}
		mimeType = NormalizedMediaMIMEType(mimeType, data)
		if mode == "image" {
			if err := ValidateImageArtifact(data, mimeType); err != nil {
				return nil, err
			}
		}
		if mode == "audio" {
			mimeType, err = ValidateGeneratedAudio(mimeType, data, config.AudioFormat)
			if err != nil {
				return nil, err
			}
		}
		item := map[string]interface{}{"dataUrl": DataURL(mimeType, data), "mimeType": mimeType}
		if mode == "audio" && len(reference.Metadata) > 0 {
			for key, value := range reference.Metadata {
				switch key {
				case "url", "dataUrl", "mimeType", "resourceId", "storageKey":
					continue
				default:
					item[key] = value
				}
			}
		}
		items = append(items, item)
	}
	switch mode {
	case "image":
		output := map[string]interface{}{"mode": "image", "images": items}
		layers := make([]map[string]any, 0)
		for index, reference := range references {
			if metadata, ok := reference.Metadata["layer"].(map[string]any); ok && len(metadata) > 0 {
				layer := make(map[string]any, len(metadata)+1)
				for key, value := range metadata {
					layer[key] = value
				}
				layer["imageIndex"] = index
				layers = append(layers, layer)
			}
		}
		if len(layers) > 0 {
			output["imageLayers"] = layers
		}
		if result.Usage != nil {
			output["usage"] = result.Usage
		}
		return output, nil
	case "video":
		return map[string]interface{}{"mode": "video", "video": items[0]}, nil
	default:
		hasStemMeta := false
		for _, item := range items {
			if m, ok := item.(map[string]interface{}); ok {
				if _, exists := m["stem_type"]; exists {
					hasStemMeta = true
					break
				}
			}
		}
		if len(items) > 1 || hasStemMeta {
			return map[string]interface{}{"mode": "audio", "audio": items[0], "audios": items}, nil
		}
		return map[string]interface{}{"mode": "audio", "audio": items[0]}, nil
	}
}

// finishProtocolAdapterResult 优先消费 create/poll 已返回的内联或 URL 结果，只有插件明确声明独立结果端点时才下载。
// 空响应或下载失败必须向上失败，不能生成伪素材；application/octet-stream 仅表示传输层未知类型，
// 不会把未知内容伪装成具体图片、视频或音频 MIME。
func FinishProtocolAdapterResult(ctx context.Context, input Input, adapter protocol.Adapter, request protocol.GenerationRequest, taskID string, result *protocol.Result, pollPolicy VideoPollPolicy) (map[string]interface{}, error) {
	if input.Mode == "video" {
		pollPolicy = videoPollPolicyForConfig(ctx, input.Config, pollPolicy)
		if auth, ok := adapter.(protocol.MediaAuthAdapter); ok {
			ctx = withVideoProtocolAuth(ctx, auth.MediaAuth())
		}
	}
	renew := func(ctx context.Context, index int) (VideoResultSource, error) {
		referenceID := ""
		if result != nil && index < len(result.Videos) {
			referenceID = strings.TrimSpace(result.Videos[index].ID)
		}
		return queryProtocolVideoSource(ctx, input, adapter, request, taskID, index, referenceID)
	}
	if ProtocolResultHasOutput(input.Mode, result) {
		return finishProtocolResult(ctx, input.Config, input.Mode, taskID, result, pollPolicy, renew)
	}
	resultAdapter, ok := adapter.(protocol.ResultAdapter)
	capability, hasCapability := adapter.(protocol.ResultCapability)
	if !ok || !hasCapability || !capability.ResultAvailable() {
		return FinishProtocolResult(ctx, input.Config, input.Mode, taskID, result, pollPolicy)
	}
	spec, err := resultAdapter.BuildResult(ctx, protocol.PollContext{BaseURL: input.Config.BaseURL, Model: request.Model, Request: request, TaskID: taskID})
	if err != nil {
		return nil, err
	}
	if input.Mode == "video" {
		source, sourceErr := protocolVideoRequestSource(input.Config, spec)
		if sourceErr != nil {
			return nil, sourceErr
		}
		item, dlErr := downloadVideoArtifactMap(ctx, input.Config, taskID, pollPolicy, source, func(ctx context.Context) (VideoResultSource, error) { return renew(ctx, 0) }, "video")
		if dlErr != nil {
			var persistErr VideoPersistError
			if errors.As(dlErr, &persistErr) {
				return nil, dlErr
			}
			return nil, fmt.Errorf("声明式协议结果下载失败：%w", dlErr)
		}
		return map[string]interface{}{"mode": "video", "video": item}, nil
	}
	data, mimeType, err := ExecuteProtocolBinaryRequest(WithRequestKind(ctx, "download"), input.Config, spec)
	if err != nil {
		return nil, fmt.Errorf("声明式协议结果下载失败：%w", err)
	}
	if len(data) == 0 {
		return nil, errors.New("声明式协议结果下载返回空内容")
	}
	mimeType = strings.TrimSpace(strings.Split(mimeType, ";")[0])
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	reference := protocol.MediaReference{DataURL: DataURL(mimeType, data), MIMEType: mimeType}
	downloaded := &protocol.Result{}
	switch input.Mode {
	case "image":
		downloaded.Images = []protocol.MediaReference{reference}
	case "audio":
		downloaded.Audios = []protocol.MediaReference{reference}
	default:
		return nil, fmt.Errorf("声明式协议结果下载不支持生成模式 %s", input.Mode)
	}
	return FinishProtocolResult(ctx, input.Config, input.Mode, taskID, downloaded, pollPolicy)
}

func protocolVideoRequestSource(config Config, spec protocol.RequestSpec) (VideoResultSource, error) {
	rawURL, err := ProtocolRequestURL(config.BaseURL, spec)
	if err != nil {
		return VideoResultSource{}, err
	}
	return VideoResultSource{
		URL: rawURL,
		ReadFile: func(ctx context.Context) (string, string, error) {
			return ExecuteProtocolVideoFileRequest(withVideoProtocolAuth(WithRequestKind(ctx, "download"), spec.Auth), config, spec)
		},
	}, nil
}

func queryProtocolVideoSource(ctx context.Context, input Input, adapter protocol.Adapter, request protocol.GenerationRequest, taskID string, index int, referenceID string) (VideoResultSource, error) {
	pollContext := protocol.PollContext{BaseURL: input.Config.BaseURL, Model: request.Model, Request: request, TaskID: taskID}
	spec, err := adapter.BuildPoll(ctx, pollContext)
	if err != nil {
		return VideoResultSource{}, err
	}
	body, err := ExecuteProtocolRequest(WithRequestKind(ctx, "poll"), input.Config, spec)
	if err != nil {
		return VideoResultSource{}, err
	}
	state, err := adapter.ParsePoll(ctx, pollContext, body)
	if err != nil {
		return VideoResultSource{}, err
	}
	if returnedID := strings.TrimSpace(state.TaskID); returnedID != "" && returnedID != strings.TrimSpace(taskID) {
		return VideoResultSource{}, errors.New("查询结果与原视频任务不一致，已停止取回")
	}
	if state.Status == protocol.StatusFailed || state.Status == protocol.StatusCancelled {
		return VideoResultSource{}, ProtocolResultError(state.Message, taskID, body)
	}
	if state.Status != protocol.StatusSucceeded {
		_, err := videoResultURL(string(state.Status), "")
		return VideoResultSource{}, err
	}
	var reference protocol.MediaReference
	found := false
	if state.Result != nil {
		if referenceID != "" {
			for _, candidate := range state.Result.Videos {
				if strings.TrimSpace(candidate.ID) == referenceID {
					if found {
						return VideoResultSource{}, errors.New("原视频任务返回重复的产物 ID，已停止取回")
					}
					reference, found = candidate, true
				}
			}
		} else if index >= 0 && index < len(state.Result.Videos) {
			reference, found = state.Result.Videos[index], true
		}
	}
	if found {
		rawURL, err := videoResultURL("succeeded", defaultString(reference.DataURL, reference.URL))
		return VideoResultSource{URL: rawURL}, err
	}
	if referenceID != "" || index != 0 {
		return VideoResultSource{}, errors.New("原视频任务没有返回对应视频产物，已停止取回")
	}
	resultAdapter, ok := adapter.(protocol.ResultAdapter)
	capability, capable := adapter.(protocol.ResultCapability)
	if !ok || !capable || !capability.ResultAvailable() {
		return VideoResultSource{}, errors.New("原视频任务没有返回可取回的结果")
	}
	spec, err = resultAdapter.BuildResult(ctx, pollContext)
	if err != nil {
		return VideoResultSource{}, err
	}
	return protocolVideoRequestSource(input.Config, spec)
}

func ProtocolResultHasOutput(mode string, result *protocol.Result) bool {
	if result == nil {
		return false
	}
	switch mode {
	case "text":
		return strings.TrimSpace(result.Text) != ""
	case "image":
		return len(result.Images) > 0
	case "video":
		return len(result.Videos) > 0
	case "audio":
		return len(result.Audios) > 0
	default:
		return false
	}
}

func ProtocolMediaBytes(ctx context.Context, config Config, reference protocol.MediaReference) ([]byte, string, error) {
	var data []byte
	var mimeType string
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		data, mimeType, err = ProtocolMediaBytesOnce(ctx, config, reference)
		if err == nil {
			return data, mimeType, nil
		}
		if attempt == 2 || !RetryableProtocolMediaDownload(err) {
			break
		}
		if waitErr := SleepContext(ctx, time.Duration(attempt+1)*time.Second); waitErr != nil {
			return nil, "", fmt.Errorf("声明式协议媒体结果下载失败：%w", waitErr)
		}
	}
	return nil, "", fmt.Errorf("声明式协议媒体结果下载失败：%w", err)
}

func ProtocolMediaBytesOnce(ctx context.Context, config Config, reference protocol.MediaReference) ([]byte, string, error) {
	if strings.TrimSpace(reference.DataURL) != "" {
		mimeType, data, err := DecodeProviderDataURL(reference.DataURL)
		return data, mimeType, err
	}
	value := strings.TrimSpace(reference.URL)
	if value == "" {
		return nil, "", errors.New("声明式协议媒体结果地址为空")
	}
	data, mimeType, err := GetProviderExternalBinary(WithRequestKind(ctx, "download"), config, value)
	return data, NormalizedMediaMIMEType(mimeType, data), err
}

func RetryableProtocolMediaDownload(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if outbound.IsConnectionInterrupted(err) {
		return true
	}
	var networkError net.Error
	if errors.As(err, &networkError) && (networkError.Timeout() || networkError.Temporary()) {
		return true
	}
	message := strings.ToLower(err.Error())
	for _, marker := range []string{"tls handshake timeout", "connection reset", "unexpected eof", "broken pipe"} {
		if strings.Contains(message, marker) {
			return true
		}
	}
	return false
}

func ProtocolResultError(message, taskID string, bodies ...[]byte) error {
	// Keep structured failure codes instead of flattening them to plugin prose.
	if len(bodies) > 0 {
		var payload map[string]interface{}
		if json.Unmarshal(bodies[0], &payload) == nil {
			requestID := firstNonEmpty(stringField(payload, "request_id"), stringField(payload, "requestId"))
			if nested, ok := payload["data"].(map[string]interface{}); ok {
				payload = nested
			}
			if errPayload, ok := payload["error"].(map[string]interface{}); ok && stringField(errPayload, "code") != "" {
				requestID = firstNonEmpty(stringField(errPayload, "request_id"), stringField(errPayload, "requestId"), stringField(payload, "request_id"), requestID)
				raw, _ := json.Marshal(map[string]interface{}{"task_id": taskID, "request_id": requestID, "error": map[string]string{"code": stringField(errPayload, "code"), "message": stringField(errPayload, "message"), "type": stringField(errPayload, "type"), "param": stringField(errPayload, "param")}})
				return NewRawPayloadError(string(raw))
			}
			if code, detail, failed := PayloadBusinessFailure(payload); failed && code != "" {
				requestID = firstNonEmpty(stringField(payload, "request_id"), stringField(payload, "requestId"), requestID)
				jobID := firstNonEmpty(taskID, stringField(payload, "task_id"), stringField(payload, "taskId"), stringField(payload, "id"))
				envelope := map[string]interface{}{
					"request_id": requestID,
					"error": map[string]string{
						"code":    code,
						"message": firstNonEmpty(detail, strings.TrimSpace(message)),
					},
				}
				if jobID != "" {
					envelope["task_id"] = jobID
				}
				raw, _ := json.Marshal(envelope)
				return NewRawPayloadError(string(raw))
			}
		}
	}
	message = strings.TrimSpace(message)
	if message == "" {
		message = "上游返回失败状态"
	}
	if taskID == "" {
		return errors.New(message)
	}
	return fmt.Errorf("声明式协议任务失败（任务 %s）：%s", taskID, message)
}

// ProtocolPollMismatchError surfaces a declarative protocol poll response that
// repeatedly returns HTTP 200 without a recognized status or output (or carries
// an unclaimed business failure), stopping infinite pending loops with safe
// structural hints for both the user and the built-in assistant.
type ProtocolPollMismatchError struct {
	TaskID string
	Reason string
	Action string
}

func (e ProtocolPollMismatchError) Error() string {
	if strings.TrimSpace(e.Action) == "" {
		return e.Reason
	}
	return e.Reason + "。" + e.Action
}

var numericBusinessCodePattern = regexp.MustCompile(`^[+-]?\d{1,20}$`)

// sanitizeBusinessErrorCode only permits safe identifier codes (via
// sanitizeProviderCode) or plain numeric business codes, never falling back to
// raw strings that could carry secrets or URLs.
func sanitizeBusinessErrorCode(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	if safe := sanitizeProviderCode(trimmed); safe != "" {
		return safe
	}
	if numericBusinessCodePattern.MatchString(trimmed) {
		return trimmed
	}
	return ""
}

func evaluateProtocolPollMismatch(state protocol.PollResult, taskID string, body []byte) error {
	if (state.Status != "" && state.Status != protocol.StatusPending) || state.Result != nil {
		return nil
	}
	if !state.StatusUnrecognized && !state.UnclaimedErrorEnvelope {
		return nil
	}
	keysHint := summarizeJSONKeys(body)
	formatKeys := func(base string) string {
		if keysHint == "" {
			return base
		}
		return base + "（响应字段：" + keysHint + "）"
	}

	if code, msg, failed := ResponseBusinessFailure(body); failed {
		if state.StatusUnrecognized || payloadHasExplicitPollError(body) {
			safeCode := sanitizeBusinessErrorCode(code)
			detail := sanitizeProviderText(msg)
			switch {
			case safeCode != "" && detail != "":
				detail = fmt.Sprintf("code=%s，%s", truncateRunes(safeCode, 40), detail)
			case safeCode != "":
				detail = fmt.Sprintf("code=%s", truncateRunes(safeCode, 40))
			case detail == "":
				detail = "未返回具体错误信息"
			}
			return ProtocolPollMismatchError{
				TaskID: taskID,
				Reason: formatKeys("上游轮询接口返回业务失败：" + detail),
				Action: "请核对自定义协议插件的 poll 请求参数以及 response.errorPaths / response.successCodes / response.status 配置，修改并重新安装后重新生成",
			}
		}
	}

	if !state.StatusUnrecognized {
		return nil
	}
	if raw := sanitizeProviderText(state.RawStatus); raw != "" {
		return ProtocolPollMismatchError{
			TaskID: taskID,
			Reason: formatKeys(fmt.Sprintf("上游轮询响应状态 %q 无法识别，且未提取到生成结果", truncateRunes(raw, 40))),
			Action: "请在协议插件的 response.status 中通过 $switch 将该状态映射为 pending / processing / succeeded / failed，并核对媒体结果字段路径",
		}
	}
	return ProtocolPollMismatchError{
		TaskID: taskID,
		Reason: formatKeys("上游轮询响应未匹配到有效状态字段，也未提取到生成结果"),
		Action: "请核对协议插件的 response.status（表达式需以 response. 开头）或 statusPaths（不带 response. 前缀）及媒体结果路径配置",
	}
}

func payloadHasExplicitPollError(body []byte) bool {
	var payload map[string]any
	if json.Unmarshal(body, &payload) != nil || len(payload) == 0 {
		return false
	}
	if msg, ok := payload["error"].(string); ok && strings.TrimSpace(msg) != "" {
		return true
	}
	if errObj, ok := payload["error"].(map[string]any); ok && len(errObj) > 0 {
		return true
	}
	if success, ok := payload["success"].(bool); ok && !success {
		return true
	}
	return false
}

// summarizeJSONKeys returns a safe key-only structural outline (depth <= 2)
// without any field values so secrets, URLs, and prompts are never leaked.
func summarizeJSONKeys(body []byte) string {
	var payload map[string]any
	if json.Unmarshal(body, &payload) != nil || len(payload) == 0 {
		return ""
	}
	return formatJSONObjectKeys(payload, 0)
}

func formatJSONObjectKeys(obj map[string]any, depth int) string {
	if len(obj) == 0 {
		return ""
	}
	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	const maxKeys = 10
	truncated := len(keys) > maxKeys
	if truncated {
		keys = keys[:maxKeys]
	}
	parts := make([]string, 0, len(keys)+1)
	for _, k := range keys {
		if depth == 0 {
			if nested, ok := obj[k].(map[string]any); ok && len(nested) > 0 {
				parts = append(parts, k+"{"+formatJSONObjectKeys(nested, depth+1)+"}")
				continue
			}
			if arr, ok := obj[k].([]any); ok {
				if len(arr) > 0 {
					if firstObj, ok := arr[0].(map[string]any); ok && len(firstObj) > 0 {
						parts = append(parts, k+"[{"+formatJSONObjectKeys(firstObj, depth+1)+"}]")
						continue
					}
				}
				parts = append(parts, k+"[]")
				continue
			}
		}
		parts = append(parts, k)
	}
	if truncated {
		parts = append(parts, "...")
	}
	return strings.Join(parts, ", ")
}
