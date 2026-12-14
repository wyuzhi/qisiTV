package generation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/protocol"
)

type localModelConfigReaderKey struct{}

// WithLocalModelConfigReader attaches a workspace local-model-config reader to
// ctx so media-tool admission (upscale, smart erase) can resolve custom BYOK
// channels without expanding domain method signatures.
func WithLocalModelConfigReader(ctx context.Context, read func() ([]byte, error)) context.Context {
	if read == nil {
		return ctx
	}
	return context.WithValue(ctx, localModelConfigReaderKey{}, read)
}

func localModelConfigReaderFromContext(ctx context.Context) func() ([]byte, error) {
	if ctx == nil {
		return nil
	}
	read, _ := ctx.Value(localModelConfigReaderKey{}).(func() ([]byte, error))
	return read
}

type localBYOKConfigSnapshot struct {
	Channels []localBYOKChannel `json:"channels"`
}

type localBYOKChannel struct {
	ID            string                    `json:"id"`
	Name          string                    `json:"name"`
	BaseURL       string                    `json:"baseUrl"`
	APIKey        string                    `json:"apiKey"`
	SecretKey     string                    `json:"secretKey"`
	CredentialRef string                    `json:"credentialRef"`
	Headers       []outbound.OutboundHeader `json:"headers"`
	Enabled       *bool                     `json:"enabled"`
	APIFormat     string                    `json:"apiFormat"`
	InterfaceType string                    `json:"interfaceType"`
	Models        []string                  `json:"models"`
	ModelProfiles []localBYOKModelProfile   `json:"modelProfiles"`
}

type localBYOKMediaCapability struct {
	Operations          []string `json:"operations,omitempty"`
	ReferenceKindsSnake []string `json:"reference_kinds,omitempty"`
	ReferenceKindsCamel []string `json:"referenceKinds,omitempty"`
	Options             []string `json:"options,omitempty"`
	MaxOutputsSnake     int      `json:"max_outputs,omitempty"`
	MaxOutputsCamel     int      `json:"maxOutputs,omitempty"`
}

func (c localBYOKMediaCapability) referenceKinds() []string {
	if len(c.ReferenceKindsCamel) > 0 {
		return c.ReferenceKindsCamel
	}
	return c.ReferenceKindsSnake
}

type localBYOKModelProfile struct {
	Model                    string                              `json:"model"`
	Capability               string                              `json:"capability"`
	Protocol                 string                              `json:"protocol"`
	MediaProtocolVersion     string                              `json:"mediaProtocolVersion"`
	MediaCapabilitiesVersion string                              `json:"mediaCapabilitiesVersion"`
	MediaCapabilities        map[string]localBYOKMediaCapability `json:"mediaCapabilities"`
	ReferenceMediaTransport  map[string]string                   `json:"referenceMediaTransport"`
}

func isCustomChannelRequest(channelID string) bool {
	trimmed := strings.TrimSpace(channelID)
	return trimmed != "" && trimmed != beeftv.ChannelID
}

func ProtocolAdapterSupportsOperation(adapter protocol.Adapter, capability, requiredOp string) bool {
	if adapter == nil || strings.TrimSpace(requiredOp) == "" {
		return false
	}
	meta := adapter.Metadata()
	if !meta.Enabled || strings.TrimSpace(meta.UnavailableReason) != "" {
		return false
	}
	if !slices.Contains(meta.Categories, protocol.Capability(capability)) {
		return false
	}
	return slices.Contains(meta.Operations, strings.ToLower(strings.TrimSpace(requiredOp)))
}

func SmartEraseOperationForInput(input Input) string {
	return smartEraseManagedOperation(input.SubtitleErase, input.Config.Model)
}

func IsOfficialManagedMediaConfig(ctx context.Context, config Config) bool {
	return managedConnection(config) || IsBeefTVVideoConfig(ctx, config)
}

func IsCustomMediaToolInput(input Input) bool {
	return isCustomChannelRequest(metadataString(input.Metadata, "channelId"))
}

func hasProtocolPluginOperation(ctx context.Context, interfaceType, capability, requiredOp string) bool {
	if strings.TrimSpace(interfaceType) == "" || strings.TrimSpace(requiredOp) == "" {
		return false
	}
	ctx = EnsureOfficialProtocolAdapter(ctx, interfaceType)
	adapter, ok := DeclarativeProtocolAdapterForContext(ctx, interfaceType)
	if !ok || adapter == nil {
		return false
	}
	return ProtocolAdapterSupportsOperation(adapter, capability, requiredOp)
}

func mediaCapabilitiesSupportOperation(caps map[string]localBYOKMediaCapability, capability, requiredOp string) bool {
	if len(caps) == 0 {
		return false
	}
	op := strings.ToLower(strings.TrimSpace(requiredOp))
	if op == "upscale" {
		c, ok := caps["upscale"]
		if !ok || !slices.Contains(c.Operations, op) {
			return false
		}
		if refKinds := c.referenceKinds(); len(refKinds) > 0 && !slices.Contains(refKinds, capability) {
			return false
		}
		return true
	}
	if c, ok := caps[capability]; ok && slices.Contains(c.Operations, op) {
		return true
	}
	return false
}

// resolveCustomMediaToolConfig resolves a non-official BYOK channel and model
// for specialized canvas tools (AI upscale, video smart erase). It accepts
// either a custom managed-media-v1 gateway advertising the operation or an
// installed protocol plugin declaring operations:[requiredOp].
func resolveCustomMediaToolConfig(
	ctx context.Context,
	channelID, modelID, capability, requiredOp string,
) (Config, error) {
	channelID = strings.TrimSpace(channelID)
	modelID = strings.TrimSpace(modelID)
	if channelID == "" || channelID == beeftv.ChannelID {
		return Config{}, BadAuthRequest("请选择有效的自定义模型渠道")
	}
	if modelID == "" {
		return Config{}, BadAuthRequest("请选择自定义处理模型")
	}
	readLocalConfig := localModelConfigReaderFromContext(ctx)
	if readLocalConfig == nil {
		return Config{}, BadAuthRequest("当前环境无法读取本地自定义渠道配置")
	}
	raw, err := readLocalConfig()
	if err != nil {
		return Config{}, BadAuthRequest("读取本地渠道配置失败：" + err.Error())
	}
	var snapshot localBYOKConfigSnapshot
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &snapshot); err != nil {
			return Config{}, BadAuthRequest("本地渠道配置格式无效")
		}
	}
	var channel *localBYOKChannel
	for i := range snapshot.Channels {
		if strings.TrimSpace(snapshot.Channels[i].ID) == channelID {
			channel = &snapshot.Channels[i]
			break
		}
	}
	if channel == nil {
		return Config{}, BadAuthRequest("找不到指定的自定义渠道：" + channelID)
	}
	if channel.Enabled != nil && !*channel.Enabled {
		return Config{}, BadAuthRequest("所选自定义渠道已停用，请先启用后重试")
	}
	if beeftv.IsManagedChannel(channel.ID, channel.CredentialRef, channel.BaseURL) {
		return Config{}, BadAuthRequest("官方算力渠道请通过官方通道提交")
	}
	baseURL := strings.TrimSpace(channel.BaseURL)
	if baseURL == "" {
		return Config{}, BadAuthRequest("自定义渠道缺少 Base URL，请先在设置中完善")
	}
	if _, err := outbound.ValidateOutboundURL(baseURL); err != nil {
		return Config{}, BadAuthRequest("自定义渠道服务地址不可用，请检查渠道 Base URL 配置")
	}
	headers, err := outbound.NormalizeOutboundHeaders(channel.Headers)
	if err != nil {
		return Config{}, BadAuthRequest("自定义渠道请求头配置无效：" + err.Error())
	}

	var profile *localBYOKModelProfile
	for i := range channel.ModelProfiles {
		if strings.TrimSpace(channel.ModelProfiles[i].Model) == modelID {
			profile = &channel.ModelProfiles[i]
			break
		}
	}
	modelListed := profile != nil
	if !modelListed {
		for _, m := range channel.Models {
			trimmed := strings.TrimSpace(m)
			if trimmed == modelID || strings.HasSuffix(trimmed, "::"+modelID) {
				modelListed = true
				break
			}
		}
	}
	if !modelListed {
		return Config{}, BadAuthRequest("所选渠道未配置该模型：" + modelID)
	}

	// Path A: Custom managed-media-v1 service declaring the operation in /v1/models.
	if profile != nil && strings.TrimSpace(profile.MediaProtocolVersion) == beeftv.MediaProtocolVersion {
		if strings.TrimSpace(channel.APIKey) == "" {
			return Config{}, BadAuthRequest("自定义媒体服务渠道缺少 API Key")
		}
		if !mediaCapabilitiesSupportOperation(profile.MediaCapabilities, capability, requiredOp) {
			return Config{}, BadAuthRequest(fmt.Sprintf("当前自定义模型未声明 %s 能力，请在服务目录检查 media_capabilities", requiredOp))
		}
		// Keep Config.ChannelID empty for local BYOK channels (ChannelID is
		// reserved for DB system channels across admission & ResolveProviderConfig).
		return Config{
			BaseURL:                 baseURL,
			APIKey:                  strings.TrimSpace(channel.APIKey),
			SecretKey:               strings.TrimSpace(channel.SecretKey),
			Headers:                 headers,
			Model:                   modelID,
			MediaProtocolVersion:    beeftv.MediaProtocolVersion,
			ReferenceMediaTransport: profile.ReferenceMediaTransport,
		}, nil
	}

	// Path B: Installed declarative / JS protocol plugin declaring operations:[requiredOp].
	effectiveProtocol := strings.TrimSpace(channel.InterfaceType)
	var transport map[string]string
	if profile != nil {
		if strings.TrimSpace(profile.Protocol) != "" {
			effectiveProtocol = strings.TrimSpace(profile.Protocol)
		}
		if profile.Capability != "" && profile.Capability != capability {
			return Config{}, BadAuthRequest(fmt.Sprintf("模型 %s 的能力为 %s，不支持 %s 处理", modelID, profile.Capability, capability))
		}
		transport = profile.ReferenceMediaTransport
	}
	if !hasProtocolPluginOperation(ctx, effectiveProtocol, capability, requiredOp) {
		return Config{}, BadAuthRequest(fmt.Sprintf("当前自定义模型所用协议未声明 %s 操作，请配置支持该操作的协议插件或兼容媒体服务", requiredOp))
	}
	if strings.TrimSpace(channel.APIKey) == "" && !interfaceNeedsNoKey(ctx, effectiveProtocol) {
		return Config{}, BadAuthRequest("自定义渠道缺少 API Key，请先在设置中填写")
	}
	return Config{
		BaseURL:                 baseURL,
		APIKey:                  strings.TrimSpace(channel.APIKey),
		SecretKey:               strings.TrimSpace(channel.SecretKey),
		Headers:                 headers,
		Model:                   modelID,
		InterfaceType:           effectiveProtocol,
		APIFormat:               strings.TrimSpace(channel.APIFormat),
		ReferenceMediaTransport: transport,
	}, nil
}

func runProtocolPluginMediaToolTask(
	ctx context.Context,
	input Input,
	capability, requiredOp, missingReason, missingAction, prepStage, submitStage string,
	prepareSource func(context.Context, Input) (Input, error),
) (map[string]any, error) {
	if !hasProtocolPluginOperation(ctx, input.Config.InterfaceType, capability, requiredOp) {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   missingReason,
			Action:   missingAction,
		}}
	}
	runtime, _ := RuntimeFromContext(ctx)
	if ResumedProviderRequestID(ctx) == "" {
		prepared, err := prepareSource(ctx, input)
		if err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
		input = prepared
		if err := ValidateMediaTransport(ctx, input); err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
		if err := setExecutionStage(ctx, runtime, prepStage); err != nil {
			return nil, err
		}
		if err := HydrateMedia(ctx, runtime.Call.UserID, &input, MediaHydrationPolicyFor(ctx, input)); err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
		if err := prepareProtocolMediaUploads(ctx, runtime.Call.UserID, &input); err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
		if runtime.ReferenceProgress != nil {
			runtime.ReferenceProgress.ClearReference()
		}
		if err := setExecutionStage(ctx, runtime, submitStage); err != nil {
			return nil, err
		}
	}
	ctx = EnsureOfficialProtocolAdapter(ctx, input.Config.InterfaceType)
	return RunDeclarativeProtocolTask(ctx, input)
}

func runProtocolPluginUpscaleTask(ctx context.Context, input Input) (map[string]any, error) {
	return runProtocolPluginMediaToolTask(
		ctx, input, input.Mode, "upscale",
		"当前自定义协议未声明 AI 超分（upscale）操作或插件未启用",
		"请在设置中检查协议插件或切换其他超分模型后重试",
		"正在准备超分素材", "正在提交超分任务",
		prepareOwnedUpscaleSource,
	)
}

func runProtocolPluginSubtitleEraseTask(ctx context.Context, input Input, managedOp string) (map[string]any, error) {
	label := resolveSmartEraseSpec(input.SubtitleErase, input.Config.Model).Prompt
	return runProtocolPluginMediaToolTask(
		ctx, input, "video", managedOp,
		fmt.Sprintf("当前自定义协议未声明 %s（%s）操作或插件未启用", label, managedOp),
		"请在设置中检查协议插件或切换其他处理模型后重试",
		"正在准备视频素材", "正在提交视频处理任务",
		prepareOwnedSubtitleEraseSource,
	)
}

func customMediaToolConfigAllowed(ctx context.Context, config Config, capability, requiredOp string) bool {
	if managedConnection(config) || IsBeefTVVideoConfig(ctx, config) {
		return true
	}
	if supportsManagedMediaEnvelope(config) {
		return true
	}
	return hasProtocolPluginOperation(ctx, config.InterfaceType, capability, requiredOp)
}

func customEstimateRejectedError() error {
	return BadAuthRequest(errors.New("自定义渠道费用由对应服务商直接结算，无需官方估价").Error())
}

// TaskProvider returns the channel provider label recorded on persisted tasks,
// reading the custom BYOK channel from input metadata and defaulting to "beeftv".
func TaskProvider(input Input) string {
	if ch := strings.TrimSpace(metadataString(input.Metadata, "channelId")); ch != "" {
		return ch
	}
	if ch := strings.TrimSpace(input.Config.ChannelID); ch != "" {
		return ch
	}
	return beeftv.ChannelID
}

// WithBYOKMediaToolContext attaches both the local config reader and protocol
// registry needed to resolve non-official upscale/smart-erase channels.
func WithBYOKMediaToolContext(ctx context.Context, read func() ([]byte, error), registry *protocol.Registry) context.Context {
	return WithProtocolRegistry(WithLocalModelConfigReader(ctx, read), registry)
}
