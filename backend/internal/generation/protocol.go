package generation

// 声明式协议插件宿主与接口类型校验。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/protocol"

	"github.com/google/uuid"
)

// runDeclarativeProtocolTask 是 JSON manifest 插件的宿主运行时。
// manifest 只能描述请求/响应映射；凭证、出站安全策略、轮询和结果下载必须由宿主统一掌握，
// 这样插件不能绕过服务端的鉴权、超时和 SSRF 防护边界。
func RunDeclarativeProtocolTask(ctx context.Context, input Input) (map[string]interface{}, error) {
	adapter, ok := DeclarativeProtocolAdapterForContext(ctx, input.Config.InterfaceType)
	if !ok {
		return nil, fmt.Errorf("接口类型 %s 未安装声明式适配器", input.Config.InterfaceType)
	}
	return RunProtocolAdapterTask(ctx, input, adapter)
}

func RunProtocolAdapterTask(ctx context.Context, input Input, adapter protocol.Adapter) (map[string]interface{}, error) {
	return RunProtocolAdapterTaskWithPolicy(ctx, input, adapter, DeclarativeProtocolPollPolicy(input.Mode))
}

func DeclarativeProtocolPollPolicy(mode string) VideoPollPolicy {
	if mode == "video" {
		return DefaultVideoPollPolicy()
	}
	policy := VideoPollPolicy{
		// An accepted asynchronous task remains queryable after a transient HTTP failure.
		RetryTransient:    true,
		Notify:            NotifyPollEvent,
		Interval:          2500 * time.Millisecond,
		MaxNotFoundMisses: 3,
		MaxDownloadTries:  3,
		Sleep:             SleepContext,
	}
	if mode == "image" {
		// A channel that stays down must end the task with the real upstream
		// error instead of polling until the image timeout.
		policy.MaxTransientFailures = 6
	}
	return policy
}

func RunProtocolAdapterTaskWithPolicy(ctx context.Context, input Input, adapter protocol.Adapter, policy VideoPollPolicy) (map[string]interface{}, error) {
	if err := checkLikeAITransport(ctx, input.Config.BaseURL); err != nil {
		return nil, err
	}
	if input.Mode == "video" {
		policy = videoPollPolicyForConfig(ctx, input.Config, policy)
	}
	if provider, ok := adapter.(protocol.ModuleProvider); ok {
		return runModuleProviderTask(ctx, input, provider, policy)
	}
	if ResumedProviderRequestID(ctx) == "" {
		if adapter.Metadata().MediaUpload != nil {
			if err := protocol.ValidateConsumedRequestInputs(adapter.Metadata(), ProtocolRequestFor(input, adapter)); err != nil {
				return nil, RequestPreparationError{Cause: err}
			}
		}
		runtime, _ := RuntimeFromContext(ctx)
		if err := prepareProtocolMediaUploads(ctx, strings.TrimSpace(runtime.Call.UserID), &input); err != nil {
			return nil, err
		}
	}
	// create、poll、download 是同一个外部任务的三个阶段：任一阶段失败都向上返回真实错误，
	// 不把“已提交但结果未知”伪装成成功，也不把下载失败降级成空结果。
	request := ProtocolRequestFor(input, adapter)
	taskID := ResumedProviderRequestID(ctx)
	var created protocol.CreateResult
	if taskID == "" {
		// 幂等键只存在于宿主请求元数据中，声明式插件可以把它映射到 Header，
		// 但不能把宿主控制字段泄漏到供应商 JSON body。恢复已有 taskID 时不会进入 create 分支。
		key := SubmissionKeyFromContext(ctx)
		if key == "" {
			key = uuid.NewString()
		}
		request.Extra["idempotencyKey"] = key
		spec, err := adapter.BuildCreate(ctx, protocol.RequestContext{BaseURL: input.Config.BaseURL, Request: request})
		if err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
		if input.Mode == "image" {
			for index, image := range request.Images {
				if image.DataURL == "" {
					continue
				}
				mime, data, err := DecodeProviderDataURL(image.DataURL)
				if err == nil {
					err = ValidateImageArtifact(data, mime)
				}
				if err != nil {
					return nil, RequestPreparationError{Cause: PreparationUserError{
						Category: CategoryInvalidParams,
						Reason:   fmt.Sprintf("参考图片 %d MIME 类型无效或内容不是图片", index+1),
						Action:   "请重新导出为 PNG/JPG/WEBP 后重试",
						Cause:    err,
					}}
				}
			}
		}
		if result, handled, streamErr := tryStreamingDeclarativeTextCreate(ctx, input, adapter, request, spec, policy); handled {
			return result, streamErr
		}
		var body []byte
		var responseType string
		if input.Mode == "audio" {
			var mime string
			body, mime, err = ExecuteProtocolBinaryRequest(WithRequestKind(ctx, "create"), input.Config, spec)
			if err == nil && strings.Contains(strings.ToLower(mime), "text/event-stream") {
				body, mime, err = readSpeechAudioEvents(ctx, body)
			}
			if err == nil && input.Config.InterfaceType == string(model.ChannelInterfaceOpenAIAudio) {
				_, err = ValidateGeneratedAudio(mime, body, input.Config.AudioFormat)
			}
		} else {
			body, responseType, err = ExecuteProtocolBinaryRequest(WithRequestKind(ctx, "create"), input.Config, spec)
		}
		if err != nil {
			if input.Mode == "video" || IsLikeAIProtocol(input.Config.InterfaceType) {
				return nil, UncertainVideoSubmission(ctx, err)
			}
			return nil, err
		}
		if parser, ok := adapter.(protocol.CreateResponseParser); ok && input.Mode == "image" {
			created, err = parser.ParseCreateResponse(ctx, body, responseType)
		} else {
			created, err = adapter.ParseCreate(ctx, body)
		}
		if err != nil {
			if input.Mode == "video" || IsLikeAIProtocol(input.Config.InterfaceType) {
				return nil, SubmissionUnknownError{Cause: err}
			}
			return nil, err
		}
		taskID = created.TaskID
		if taskID == "" && (created.Status == protocol.StatusFailed || created.Status == protocol.StatusCancelled) {
			if explicitID, _ := extractExplicitProviderJobID(body); explicitID != "" {
				taskID = explicitID
			}
		}
		if created.Status == protocol.StatusFailed || created.Status == protocol.StatusCancelled {
			return nil, ProtocolResultError(created.Message, taskID, body)
		}
		if created.Status == protocol.StatusSucceeded {
			return FinishProtocolAdapterResult(ctx, input, adapter, request, taskID, created.Result, policy)
		}
		if taskID == "" {
			extracted, extractErr := ExtractProviderTaskID(body)
			if extractErr != nil {
				return nil, extractErr
			}
			taskID = extracted
		}
		if taskID == "" {
			return nil, SubmissionUnknownError{Cause: errors.New("创建请求未返回可查询的任务 ID，请核对供应商任务记录")}
		}
	}

	unrecognizedPolls := 0
	maxUnrecognizedPolls := max(NormalizeVideoPollPolicy(policy).MaxMalformedResponses, 3)

	return RunVideoPollLoop(ctx, taskID, policy, func(ctx context.Context) (VideoPollOutcome, error) {
		spec, err := adapter.BuildPoll(ctx, protocol.PollContext{BaseURL: input.Config.BaseURL, Model: request.Model, Request: request, TaskID: taskID})
		if err != nil {
			return VideoPollOutcome{}, err
		}
		body, err := ExecuteProtocolRequest(WithRequestKind(ctx, "poll"), input.Config, spec)
		if err != nil {
			var httpErr HTTPError
			if input.Mode == "image" && errors.As(err, &httpErr) && httpErr.StatusCode == 404 {
				// Losing an accepted image task's query endpoint does not prove
				// that its model is missing or that generation failed. Video and
				// audio keep their previous outcome: a repeated 404 ends the task.
				return VideoPollOutcome{}, StatePendingError{TaskID: taskID, Cause: err}
			}
			return VideoPollOutcome{}, err
		}
		state, err := adapter.ParsePoll(ctx, protocol.PollContext{BaseURL: input.Config.BaseURL, Model: request.Model, Request: request, TaskID: taskID}, body)
		if err != nil {
			return VideoPollOutcome{}, err
		}
		if state.TaskID != "" {
			taskID = state.TaskID
		}
		switch state.Status {
		case protocol.StatusSucceeded:
			unrecognizedPolls = 0
			result, err := FinishProtocolAdapterResult(ctx, input, adapter, request, taskID, state.Result, policy)
			return VideoPollOutcome{Done: err == nil, Result: result}, err
		case protocol.StatusFailed, protocol.StatusCancelled:
			unrecognizedPolls = 0
			return VideoPollOutcome{}, ProtocolResultError(state.Message, taskID, body)
		}
		if mismatchErr := evaluateProtocolPollMismatch(state, taskID, body); mismatchErr != nil {
			unrecognizedPolls++
			if unrecognizedPolls >= maxUnrecognizedPolls {
				return VideoPollOutcome{}, mismatchErr
			}
			return VideoPollOutcome{}, nil
		}
		unrecognizedPolls = 0
		return VideoPollOutcome{}, nil
	})
}

func extractProviderTaskIDFromMap(payload map[string]any, allowRequestID bool) (string, error) {
	if payload == nil {
		return "", nil
	}
	var firstErr error
	recordErr := func(err error) {
		if firstErr == nil && err != nil {
			firstErr = err
		}
	}

	// 1. Top-level explicit task_id / taskId / TaskId always takes precedence.
	if id, err := firstJSONString(payload, "task_id", "taskId", "TaskId"); id != "" {
		return id, nil
	} else {
		recordErr(err)
	}

	// 2. DashScope envelopes always wrap results in an "output" object and include
	// a tracing request_id. Only accept explicit task_id / taskId / TaskId inside
	// output (never generic output.id) and never fall back to tracing request_id.
	output, hasDashScopeOutput := payload["output"].(map[string]any)
	if hasDashScopeOutput {
		if id, err := firstJSONString(output, "task_id", "taskId", "TaskId"); id != "" {
			return id, nil
		} else {
			recordErr(err)
		}
	}

	// 3. Legacy compatibility order on top-level fields.
	topKeys := []string{"id", "name"}
	if allowRequestID && !hasDashScopeOutput {
		topKeys = []string{"id", "request_id", "requestId", "name"}
	}
	if id, err := firstJSONString(payload, topKeys...); id != "" {
		return id, nil
	} else {
		recordErr(err)
	}

	// 4. Nested data / Response containers.
	nestedKeys := []string{"task_id", "taskId", "TaskId", "id"}
	if allowRequestID && !hasDashScopeOutput {
		nestedKeys = []string{"task_id", "taskId", "TaskId", "id", "request_id", "requestId"}
	}
	for _, key := range []string{"data", "Response"} {
		if data, ok := payload[key].(map[string]any); ok {
			if id, err := firstJSONString(data, nestedKeys...); id != "" {
				return id, nil
			} else {
				recordErr(err)
			}
		}
	}

	return "", firstErr
}

func ExtractProviderTaskID(body []byte) (string, error) {
	var payload map[string]any
	if json.Unmarshal(body, &payload) != nil {
		return "", nil
	}
	return extractProviderTaskIDFromMap(payload, true)
}

func extractExplicitProviderJobID(body []byte) (string, error) {
	var payload map[string]any
	if json.Unmarshal(body, &payload) != nil {
		return "", nil
	}
	return extractProviderTaskIDFromMap(payload, false)
}

// queryProtocolAdapterVideoTask 只读取一次已有的声明式 Provider 任务。
// 人工恢复走此路径，因此检查本地失败任务时绝不会创建第二个上游任务。
func QueryProtocolAdapterVideoTask(ctx context.Context, input Input, adapter protocol.Adapter, taskID string) (map[string]interface{}, string, error) {
	if channelurl.IsPlaintextLikeAI(input.Config.BaseURL) {
		return nil, "", StatePendingError{TaskID: taskID, Cause: channelurl.ErrLikeAIPlaintext}
	}
	if provider, ok := adapter.(protocol.ModuleProvider); ok {
		return queryModuleProviderOnce(ctx, input, provider, taskID)
	}
	request := ProtocolRequestFor(input, adapter)
	pollContext := protocol.PollContext{BaseURL: input.Config.BaseURL, Model: request.Model, Request: request, TaskID: taskID}
	spec, err := adapter.BuildPoll(ctx, pollContext)
	if err != nil {
		return nil, "", err
	}
	body, err := ExecuteProtocolRequest(WithRequestKind(ctx, "poll"), input.Config, spec)
	if err != nil {
		return nil, "", err
	}
	state, err := adapter.ParsePoll(ctx, pollContext, body)
	if err != nil {
		return nil, "", err
	}
	providerStatus := string(state.Status)
	switch state.Status {
	case protocol.StatusSucceeded:
		result, err := FinishProtocolAdapterResult(ctx, input, adapter, request, taskID, state.Result, DefaultVideoPollPolicy())
		return result, providerStatus, err
	case protocol.StatusFailed, protocol.StatusCancelled:
		return nil, providerStatus, ProtocolResultError(state.Message, taskID, body)
	case protocol.StatusPending, protocol.StatusProcessing:
		return nil, providerStatus, nil
	default:
		return nil, providerStatus, fmt.Errorf("声明式协议任务 %s 返回未知状态：%s", taskID, providerStatus)
	}
}

// tryStreamingDeclarativeTextCreate 让已知文本线协议在 Resolve 后的 StreamText 真正到达 OnTextDelta。
// 其它声明式插件仍走 JSON 创建；上游忽略 stream 并返回 JSON 时回退 ParseCreate。
func tryStreamingDeclarativeTextCreate(ctx context.Context, input Input, adapter protocol.Adapter, request protocol.GenerationRequest, spec protocol.RequestSpec, policy VideoPollPolicy) (map[string]interface{}, bool, error) {
	if input.Mode != "text" || !input.StreamText {
		return nil, false, nil
	}
	// The resolved ID, not the saved one: a model still saved with a retired
	// alias runs the same interface and must stream the same way.
	wire := streamingTextWire(adapter.Metadata().ID)
	if wire == "" {
		return nil, false, nil
	}
	body := ProtocolBodyObject(spec.Body)
	if body == nil {
		return nil, true, errors.New("声明式文本请求体必须是 JSON 对象")
	}
	body["stream"] = true
	if wire == "chat-completion" {
		if err := ensureChatCompletionStreamUsage(body); err != nil {
			return nil, true, err
		}
	}
	spec.Body = body
	parser := NewStreamingAgentParser(wire, input.OnTextDelta)
	parser.emitReasoning = input.OnReasoningDelta
	data, mime, err := ExecuteProtocolBinaryRequestWithConsumer(WithRequestKind(ctx, "create"), input.Config, spec, parser.Consume)
	if err != nil {
		return nil, true, err
	}
	if strings.Contains(strings.ToLower(mime), "event-stream") {
		parser.Flush()
		parsed, err := parser.Result()
		if err != nil {
			return nil, true, err
		}
		if strings.TrimSpace(stringField(parsed, "text")) == "" {
			return nil, true, errors.New("流式文本接口没有返回内容")
		}
		result := map[string]interface{}{"mode": "text", "text": stringField(parsed, "text")}
		if reasoning := strings.TrimSpace(stringField(parsed, "reasoning")); reasoning != "" {
			result["reasoning"] = reasoning
		}
		return result, true, nil
	}
	created, err := adapter.ParseCreate(ctx, data)
	if err != nil {
		return nil, true, err
	}
	taskID := created.TaskID
	if taskID == "" && (created.Status == protocol.StatusFailed || created.Status == protocol.StatusCancelled) {
		if explicitID, _ := extractExplicitProviderJobID(data); explicitID != "" {
			taskID = explicitID
		}
	}
	if created.Status == protocol.StatusFailed || created.Status == protocol.StatusCancelled {
		return nil, true, ProtocolResultError(created.Message, taskID, data)
	}
	if created.Status == protocol.StatusSucceeded {
		result, finishErr := FinishProtocolAdapterResult(ctx, input, adapter, request, taskID, created.Result, policy)
		return result, true, finishErr
	}
	if taskID == "" {
		if extracted, extractErr := ExtractProviderTaskID(data); extractErr == nil {
			taskID = extracted
		}
	}
	return nil, true, SubmissionUnknownError{Cause: errors.New("流式文本创建未返回最终结果")}
}

func streamingTextWire(interfaceType string) string {
	switch strings.TrimSpace(interfaceType) {
	case "chat-completion":
		return "chat-completion"
	case string(model.ChannelInterfaceOpenAIResponse), "responses":
		return "responses"
	case string(model.ChannelInterfaceClaudeAPI):
		return "claude-api"
	default:
		return ""
	}
}

func ValidateGenerationInterface(mode string, interfaceType string) error {
	// Standalone callers (including legacy tests and migration tools) may not
	// have a Service/plugin runtime. Use the shipped declarative catalog first;
	// fall back to host builtins only when the package catalog is unavailable.
	registry := LoadOfficialFallbackRegistry()
	if registry == nil {
		registry = protocol.Builtins()
	} else if _, ok := registry.Resolve(strings.TrimSpace(interfaceType)); !ok {
		// A deployment may ship only a subset of the optional plugin catalog.
		// Preserve the host-backed builtins for standalone validation instead of
		// reporting a false "not installed" error for those interfaces.
		if _, builtinOK := protocol.Builtins().Resolve(strings.TrimSpace(interfaceType)); builtinOK {
			registry = protocol.Builtins()
		}
	}
	return ValidateGenerationInterfaceWithRegistry(registry, mode, interfaceType)
}

func ValidateGenerationInterfaceWithRegistry(registry *protocol.Registry, mode string, interfaceType string) error {
	interfaceType = strings.TrimSpace(interfaceType)
	if interfaceType == "" {
		return nil
	}
	adapter, ok := registry.Resolve(interfaceType)
	if !ok {
		return fmt.Errorf("接口类型 %s 未安装", interfaceType)
	}
	metadata := adapter.Metadata()
	if !metadata.Enabled || metadata.UnavailableReason != "" {
		return fmt.Errorf("接口类型 %s 当前不可用：%s", interfaceType, metadata.UnavailableReason)
	}
	if mode != "" && !ProtocolCapabilityMatches(metadata, protocol.Capability(mode)) {
		return fmt.Errorf("接口类型 %s 不支持%s生成", interfaceType, mode)
	}
	return nil
}

func ProtocolCapabilityMatches(metadata protocol.Metadata, capability protocol.Capability) bool {
	for _, item := range metadata.Categories {
		if item == capability {
			return true
		}
	}
	return false
}
