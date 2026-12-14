package task

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/protocol"
	"qisitv/backend/internal/transcription"
)

type localTranscriptionConfigSnapshot struct {
	Channels []localTranscriptionChannel `json:"channels"`
}

type localTranscriptionChannel struct {
	ID            string                      `json:"id"`
	BaseURL       string                      `json:"baseUrl"`
	APIKey        string                      `json:"apiKey"`
	CredentialRef string                      `json:"credentialRef"`
	Headers       []outbound.OutboundHeader   `json:"headers"`
	Enabled       *bool                       `json:"enabled"`
	InterfaceType string                      `json:"interfaceType"`
	Models        []string                    `json:"models"`
	ModelProfiles []localTranscriptionProfile `json:"modelProfiles"`
}

type localTranscriptionProfile struct {
	Model                  string   `json:"model"`
	Capability             string   `json:"capability"`
	Protocol               string   `json:"protocol"`
	SupportedEndpointTypes []string `json:"supportedEndpointTypes"`
}

// SplitTranscriptionModelSelection splits "<channelId>::<modelId>" into its
// channel and model parts. Plain "<modelId>" and "beeftv::<modelId>" both map
// to the official BeefTV managed path (channelID == "").
func SplitTranscriptionModelSelection(raw string) (channelID, modelID string) {
	trimmed := strings.TrimSpace(raw)
	if idx := strings.Index(trimmed, "::"); idx >= 0 {
		ch := strings.TrimSpace(trimmed[:idx])
		model := strings.TrimSpace(trimmed[idx+2:])
		if ch == "" || ch == beeftv.ChannelID {
			return "", model
		}
		return ch, model
	}
	return "", trimmed
}

func isTranscriptionEndpointType(endpoint string) bool {
	switch strings.ToLower(strings.TrimSpace(endpoint)) {
	case "audio.transcriptions", "audio-transcriptions", "transcriptions":
		return true
	default:
		return false
	}
}

func protocolAllowsTranscriptionNoKey(registry *protocol.Registry, protocolID string) bool {
	if registry == nil || strings.TrimSpace(protocolID) == "" {
		return false
	}
	adapter, ok := registry.Resolve(strings.TrimSpace(protocolID))
	if !ok || adapter == nil {
		return false
	}
	auth, ok := adapter.(protocol.MediaAuthAdapter)
	return ok && strings.EqualFold(strings.TrimSpace(auth.MediaAuth().Type), "none")
}

func protocolDeclaresTranscription(registry *protocol.Registry, protocolID string) bool {
	if registry == nil || strings.TrimSpace(protocolID) == "" {
		return false
	}
	adapter, ok := registry.Resolve(strings.TrimSpace(protocolID))
	if !ok || adapter == nil || !adapter.Metadata().Enabled || strings.TrimSpace(adapter.Metadata().UnavailableReason) != "" {
		return false
	}
	return slices.Contains(adapter.Metadata().Operations, "transcription")
}

// ResolveCustomTranscriptionChannel validates a custom OpenAI-compatible
// transcription channel ("<channelId>::<modelId>") from local-model-config.json
// and constructs an SSRF-safe transcription.Client targeting /v1/audio/transcriptions.
func ResolveCustomTranscriptionChannel(
	readLocalConfig func() ([]byte, error),
	registry *protocol.Registry,
	channelID, modelID string,
) (*transcription.Client, error) {
	channelID = strings.TrimSpace(channelID)
	modelID = strings.TrimSpace(modelID)
	if channelID == "" || channelID == beeftv.ChannelID || modelID == "" {
		return nil, kernel.BadAuthRequest("请选择有效的自定义转写渠道与模型")
	}
	if readLocalConfig == nil {
		return nil, kernel.BadAuthRequest("当前环境无法读取本地自定义渠道配置")
	}
	raw, err := readLocalConfig()
	if err != nil {
		return nil, kernel.BadAuthRequest("读取本地渠道配置失败：" + err.Error())
	}
	var snapshot localTranscriptionConfigSnapshot
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &snapshot); err != nil {
			return nil, kernel.BadAuthRequest("本地渠道配置格式无效")
		}
	}
	var channel *localTranscriptionChannel
	for i := range snapshot.Channels {
		if strings.TrimSpace(snapshot.Channels[i].ID) == channelID {
			channel = &snapshot.Channels[i]
			break
		}
	}
	if channel == nil {
		return nil, kernel.BadAuthRequest("找不到指定的自定义转写渠道：" + channelID)
	}
	if channel.Enabled != nil && !*channel.Enabled {
		return nil, kernel.BadAuthRequest("所选自定义转写渠道已停用，请先启用后重试")
	}
	if beeftv.IsManagedChannel(channel.ID, channel.CredentialRef, channel.BaseURL) {
		return nil, kernel.BadAuthRequest("官方算力转写模型请直接使用官方模型选项")
	}
	baseURL := strings.TrimSpace(channel.BaseURL)
	if baseURL == "" {
		return nil, kernel.BadAuthRequest("自定义转写渠道缺少 Base URL，请先在设置中完善")
	}
	if _, err := outbound.ValidateOutboundURL(baseURL); err != nil {
		return nil, kernel.BadAuthRequest("自定义转写服务地址不可用，请检查渠道 Base URL 配置")
	}

	var profile *localTranscriptionProfile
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
		return nil, kernel.BadAuthRequest("所选渠道未配置该转写模型：" + modelID)
	}

	effectiveProtocol := strings.TrimSpace(channel.InterfaceType)
	if profile != nil && strings.TrimSpace(profile.Protocol) != "" {
		effectiveProtocol = strings.TrimSpace(profile.Protocol)
	}
	eligible := false
	if profile != nil {
		for _, ep := range profile.SupportedEndpointTypes {
			if isTranscriptionEndpointType(ep) {
				eligible = true
				break
			}
		}
	}
	if !eligible && protocolDeclaresTranscription(registry, effectiveProtocol) {
		eligible = true
	}
	if !eligible {
		return nil, kernel.BadAuthRequest("该自定义模型未启用语音转写（audio.transcriptions）能力，请在模型设置中开启后重试")
	}
	apiKey := strings.TrimSpace(channel.APIKey)
	if apiKey == "" && !protocolAllowsTranscriptionNoKey(registry, effectiveProtocol) {
		return nil, kernel.BadAuthRequest("自定义转写渠道缺少 API Key，请先在设置中填写")
	}

	headers, err := outbound.NormalizeOutboundHeaders(channel.Headers)
	if err != nil {
		return nil, kernel.BadAuthRequest("自定义转写渠道请求头配置无效：" + err.Error())
	}

	client := transcription.NewClient(baseURL)
	client.HTTP = outbound.OutboundHTTPClient(20 * time.Minute)
	client.Model = modelID
	client.APIKey = apiKey
	if len(headers) > 0 {
		client.Headers = make(http.Header, len(headers))
		for _, h := range headers {
			client.Headers.Add(h.Name, h.Value)
		}
	}
	return client, nil
}

func BindTranscriptionModelWithConfig(
	beef *beeftv.Service,
	readLocalConfig func() ([]byte, error),
	registry *protocol.Registry,
	modelSelection string,
) (string, error) {
	channelID, modelID := SplitTranscriptionModelSelection(modelSelection)
	if channelID != "" {
		if _, err := ResolveCustomTranscriptionChannel(readLocalConfig, registry, channelID, modelID); err != nil {
			return "", err
		}
		return "", nil
	}
	return BindTranscriptionModel(beef, modelID)
}

func ResolveTranscriptionClientWithConfig(
	ctx context.Context,
	beef *beeftv.Service,
	readLocalConfig func() ([]byte, error),
	registry *protocol.Registry,
	modelSelection string,
) (*transcription.Client, error) {
	selection := strings.TrimSpace(modelSelection)
	if selection == "" {
		return ResolveTranscriptionClient(ctx, beef, "")
	}
	channelID, modelID := SplitTranscriptionModelSelection(selection)
	if channelID != "" {
		return ResolveCustomTranscriptionChannel(readLocalConfig, registry, channelID, modelID)
	}
	return ResolveTranscriptionClient(ctx, beef, modelID)
}
