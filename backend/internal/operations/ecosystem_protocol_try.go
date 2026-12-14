package operations

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/protocol"
)

func redactDryRunHeaders(headers map[string]string) map[string]string {
	if len(headers) == 0 {
		return headers
	}
	out := make(map[string]string, len(headers))
	for k, v := range headers {
		lower := strings.ToLower(strings.TrimSpace(k))
		if strings.Contains(lower, "auth") || strings.Contains(lower, "cookie") || strings.Contains(lower, "key") || strings.Contains(lower, "token") || strings.Contains(lower, "secret") {
			out[k] = "[redacted]"
		} else {
			out[k] = v
		}
	}
	return out
}

func decodeSampleResponseJSON(raw json.RawMessage) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil, InvalidArg("sample_response_invalid", "样例响应字符串格式无效")
		}
		trimmed = bytes.TrimSpace([]byte(text))
	}
	if len(trimmed) == 0 || !json.Valid(trimmed) {
		return nil, InvalidArg("sample_response_invalid", "样例响应必须是合法 JSON 对象")
	}
	return trimmed, nil
}

func opPluginProtocolInspect(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.Ecosystem == nil || ctx.Ecosystem.Plugins() == nil {
		return nil, Unsupported("plugin_unavailable", "插件中心未初始化")
	}
	var args struct {
		ID string `json:"id"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	target := strings.TrimSpace(args.ID)
	if target == "" {
		return nil, InvalidArg("plugin_id_required", "id 必填，可填插件 ID 或协议 provider ID（如 kling-image、volcengine-jimeng-image 或 custom-...）")
	}
	views := ctx.Ecosystem.Plugins().List()
	for _, v := range views {
		matchedProvider := ""
		matched := strings.EqualFold(v.Manifest.ID, target)
		if !matched {
			for _, p := range v.Manifest.Contributes.Providers {
				if strings.EqualFold(p.ID, target) {
					matched = true
					matchedProvider = p.ID
					break
				}
			}
		}
		if !matched {
			continue
		}
		manifest := v.Manifest
		// 剥离大段说明文档文本，保留完整声明式字段供助手直接参考或增量修改。
		manifest.Documentation = ""
		result := map[string]any{
			"pluginId":   v.Manifest.ID,
			"name":       v.Manifest.Name,
			"version":    v.Manifest.Version,
			"source":     v.Source,
			"status":     v.Status,
			"apiVersion": v.Manifest.APIVersion,
			"manifest":   manifest,
		}
		if matchedProvider != "" {
			result["matchedProviderId"] = matchedProvider
		}
		return result, nil
	}
	return nil, NotFound("plugin_not_found", fmt.Sprintf("未找到插件或协议 %q；请先调用 plugin.catalog 查看全部可用 ID", target))
}

func opPluginProtocolTry(_ *Context, raw json.RawMessage) (any, error) {
	var args struct {
		Manifest             json.RawMessage `json:"manifest"`
		InterfaceID          string          `json:"interfaceId,omitempty"`
		Model                string          `json:"model,omitempty"`
		Prompt               string          `json:"prompt,omitempty"`
		BaseURL              string          `json:"baseUrl,omitempty"`
		TaskID               string          `json:"taskId,omitempty"`
		AspectRatio          string          `json:"aspectRatio,omitempty"`
		Resolution           string          `json:"resolution,omitempty"`
		Quality              string          `json:"quality,omitempty"`
		Duration             int             `json:"duration,omitempty"`
		ImageCount           int             `json:"imageCount,omitempty"`
		Options              map[string]any  `json:"options,omitempty"`
		SampleCreateResponse json.RawMessage `json:"sampleCreateResponse,omitempty"`
		SamplePollResponse   json.RawMessage `json:"samplePollResponse,omitempty"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	manifestBytes, err := decodeManifestRaw(args.Manifest)
	if err != nil {
		return nil, err
	}
	var manifest protocol.Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, InvalidArg("manifest_invalid", "manifest 不是合法 JSON："+err.Error())
	}
	adapters, err := protocol.LoadInstalledProviders(manifestBytes)
	if err != nil {
		return nil, InvalidArg("manifest_invalid", "协议校验失败："+err.Error())
	}
	var adapter protocol.Adapter
	var provider protocol.ManifestProvider
	targetID := strings.TrimSpace(args.InterfaceID)
	for i, cand := range adapters {
		if (targetID == "" && len(adapters) == 1) || cand.Metadata().ID == targetID {
			adapter = cand
			if i < len(manifest.Contributes.Providers) {
				provider = manifest.Contributes.Providers[i]
			}
			break
		}
	}
	if adapter == nil {
		return nil, InvalidArg("interface_not_found", "未找到目标接口，多接口插件请指定 interfaceId")
	}
	if strings.TrimSpace(provider.Module) != "" {
		return nil, InvalidArg("module_provider_unsupported", "该接口依赖 JS 模块实现，不能离线试跑")
	}
	capKind := protocol.CapabilityText
	if cats := adapter.Metadata().Categories; len(cats) > 0 {
		capKind = cats[0]
	}
	modelID := strings.TrimSpace(args.Model)
	if modelID == "" {
		modelID = "test-model"
	}
	prompt := strings.TrimSpace(args.Prompt)
	if prompt == "" {
		prompt = "test prompt"
	}
	req := protocol.GenerationRequest{
		Capability:  capKind,
		Model:       modelID,
		Prompt:      prompt,
		AspectRatio: strings.TrimSpace(args.AspectRatio),
		Resolution:  strings.TrimSpace(args.Resolution),
		Quality:     strings.TrimSpace(args.Quality),
		Duration:    args.Duration,
		ImageCount:  args.ImageCount,
	}
	if len(args.Options) > 0 {
		req.ProviderOptions = map[string]map[string]any{adapter.Metadata().ID: args.Options}
	}
	spec, err := adapter.BuildCreate(context.Background(), protocol.RequestContext{
		BaseURL: strings.TrimSpace(args.BaseURL),
		Request: req,
	})
	if err != nil {
		return nil, InvalidArg("request_build_failed", "构造 create 请求失败："+err.Error())
	}
	base := strings.TrimSpace(args.BaseURL)
	if base == "" {
		base = provider.BaseURL
	}
	target := resolveDryRunURL(base, spec)
	authDesc := describeDryRunAuth(spec.Auth, provider.Auth)

	warnings := make([]string, 0)
	result := map[string]any{
		"interface":   adapter.Metadata().ID,
		"method":      spec.Method,
		"url":         target,
		"contentType": spec.ContentType,
		"headers":     redactDryRunHeaders(spec.Headers),
		"query":       spec.Query,
		"body":        spec.Body,
		"auth":        authDesc,
		"note":        "仅离线构造请求与解析样例响应，未发出真实网络请求，也未使用密钥。",
	}

	taskID := strings.TrimSpace(args.TaskID)
	sampleCreate, err := decodeSampleResponseJSON(args.SampleCreateResponse)
	if err != nil {
		return nil, err
	}
	if len(sampleCreate) > 0 {
		created, parseErr := adapter.ParseCreate(context.Background(), sampleCreate)
		if parseErr != nil {
			return nil, InvalidArg("sample_create_parse_failed", "解析 sampleCreateResponse 失败："+parseErr.Error())
		}
		parsedCreate := summarizeParsedResult(created.TaskID, created.Status, created.RawStatus, created.StatusUnrecognized, created.Message, created.Result)
		if provider.Poll != nil && created.Status != protocol.StatusSucceeded && created.Status != protocol.StatusFailed && strings.TrimSpace(created.TaskID) == "" {
			warn := "异步协议解析 sampleCreateResponse 未提取到 taskId，运行时将无法发起轮询；请核对 response.taskId（带 response. 前缀）或 response.taskIdPaths（不带前缀）。"
			parsedCreate["warning"] = warn
			warnings = append(warnings, warn)
		}
		result["parsedCreate"] = parsedCreate
		if strings.TrimSpace(created.TaskID) != "" && taskID == "" {
			taskID = strings.TrimSpace(created.TaskID)
		}
	}
	if taskID == "" {
		taskID = "task-demo-123"
	}

	if provider.Poll != nil {
		pollSpec, pollErr := adapter.BuildPoll(context.Background(), protocol.PollContext{
			BaseURL: base,
			Model:   modelID,
			Request: req,
			TaskID:  taskID,
		})
		if pollErr != nil {
			return nil, InvalidArg("poll_build_failed", "构造 poll 请求失败："+pollErr.Error())
		}
		pollURL := resolveDryRunURL(base, pollSpec)
		result["pollPreview"] = map[string]any{
			"method":      pollSpec.Method,
			"url":         pollURL,
			"contentType": pollSpec.ContentType,
			"headers":     redactDryRunHeaders(pollSpec.Headers),
			"query":       pollSpec.Query,
			"body":        pollSpec.Body,
			"auth":        describeDryRunAuth(pollSpec.Auth, provider.Auth),
		}
		if !pollRequestCarriesTaskID(pollURL, pollSpec, taskID) {
			warnings = append(warnings, "poll 请求中未检测到 taskId（URL、query 与 body 均未包含 "+taskID+"）；在 JSON body 中传任务 ID 必须写 {\"$ref\": \"taskId\"}，不要写 {{taskId}}（{{taskId}} 仅在 path 字符串中生效）。")
		}
		if len(provider.Response.ErrorPaths) == 0 && len(provider.Response.SuccessCodes) == 0 {
			warnings = append(warnings, "未声明 response.errorPaths；若上游在 HTTP 200 中通过 code / error 返回业务失败，请补充 errorPaths（不带 response. 前缀）及 successCodes。")
		}
	}

	samplePoll, err := decodeSampleResponseJSON(args.SamplePollResponse)
	if err != nil {
		return nil, err
	}
	if len(samplePoll) > 0 {
		polled, parseErr := adapter.ParsePoll(context.Background(), protocol.PollContext{
			BaseURL: base,
			Model:   modelID,
			Request: req,
			TaskID:  taskID,
		}, samplePoll)
		if parseErr != nil {
			return nil, InvalidArg("sample_poll_parse_failed", "解析 samplePollResponse 失败："+parseErr.Error())
		}
		parsedPoll := summarizeParsedResult(polled.TaskID, polled.Status, polled.RawStatus, polled.StatusUnrecognized, polled.Message, polled.Result)
		if warn := diagnoseDryRunPollParse(polled, samplePoll, provider.Result != nil); warn != "" {
			parsedPoll["warning"] = warn
			warnings = append(warnings, warn)
		}
		result["parsedPoll"] = parsedPoll
	} else if provider.Poll != nil {
		warnings = append(warnings, "建议再传入文档里的完成态 JSON 作为 samplePollResponse 重跑一次 plugin.protocol.try，确认 status 和图片/视频结果都能正确提取后再安装。")
	}

	if len(warnings) > 0 {
		result["warnings"] = warnings
	}
	return result, nil
}

func resolveDryRunURL(base string, spec protocol.RequestSpec) string {
	target := spec.Path
	if base != "" {
		if resolved, err := generation.ProtocolRequestURL(base, spec); err == nil {
			target = resolved
		}
	}
	return target
}

func describeDryRunAuth(specAuth, providerAuth protocol.ManifestAuth) string {
	auth := specAuth
	if strings.TrimSpace(auth.Type) == "" {
		auth = providerAuth
	}
	if strings.TrimSpace(auth.Type) == "" {
		return "未声明"
	}
	return fmt.Sprintf("%s（读取配置字段 %s）", auth.Type, auth.Field)
}

func pollRequestCarriesTaskID(pollURL string, spec protocol.RequestSpec, taskID string) bool {
	if taskID == "" {
		return true
	}
	if strings.Contains(pollURL, taskID) {
		return true
	}
	for _, values := range spec.Query {
		for _, value := range values {
			if strings.Contains(value, taskID) {
				return true
			}
		}
	}
	if spec.Body != nil {
		if encoded, err := json.Marshal(spec.Body); err == nil && strings.Contains(string(encoded), taskID) {
			return true
		}
	}
	for _, value := range spec.Headers {
		if strings.Contains(value, taskID) {
			return true
		}
	}
	return false
}

func summarizeParsedResult(taskID string, status protocol.Status, rawStatus string, statusUnrecognized bool, message string, res *protocol.Result) map[string]any {
	out := map[string]any{
		"taskId":             taskID,
		"status":             status,
		"statusUnrecognized": statusUnrecognized,
	}
	if rawStatus != "" {
		out["rawStatus"] = rawStatus
	}
	if message != "" {
		out["message"] = message
	}
	if res != nil {
		out["imageCount"] = len(res.Images)
		out["videoCount"] = len(res.Videos)
		out["audioCount"] = len(res.Audios)
		if res.Text != "" {
			out["text"] = res.Text
		}
		if len(res.Images) > 0 {
			out["images"] = res.Images
		}
		if len(res.Videos) > 0 {
			out["videos"] = res.Videos
		}
		if len(res.Audios) > 0 {
			out["audios"] = res.Audios
		}
	} else {
		out["imageCount"] = 0
		out["videoCount"] = 0
		out["audioCount"] = 0
	}
	return out
}

func diagnoseDryRunPollParse(state protocol.PollResult, samplePoll []byte, hasSeparateResultOp bool) string {
	if state.StatusUnrecognized {
		if state.RawStatus != "" {
			return fmt.Sprintf("解析 samplePollResponse 得到的原始状态 %q 不在内置标准状态词中，运行时会被默认成 pending 无限等待；请用 $switch 将其映射为 pending / processing / succeeded / failed。", state.RawStatus)
		}
		return "解析 samplePollResponse 未匹配到状态字段且未提取到媒体产物；请核对 response.status（需以 response. 开头）或 statusPaths（不带前缀）以及 images/videos/audios 映射。"
	}
	if !hasSeparateResultOp && state.Status == protocol.StatusSucceeded && (state.Result == nil || (state.Result.Text == "" && len(state.Result.Images) == 0 && len(state.Result.Videos) == 0 && len(state.Result.Audios) == 0)) {
		return "解析 samplePollResponse 状态已为 succeeded，但提取到 0 个输出媒体/文本；请核对 response.images / response.videos / response.audios / response.resultUrlPaths 路径。"
	}
	if state.Status == protocol.StatusPending && state.UnclaimedErrorEnvelope {
		if code, msg, failed := generation.ResponseBusinessFailure(samplePoll); failed {
			return fmt.Sprintf("samplePollResponse 命中了通用业务失败（code=%s, msg=%s），但插件未声明 response.errorPaths / response.successCodes，运行时会被当成 pending；请按文档补齐。", code, msg)
		}
	}
	return ""
}
