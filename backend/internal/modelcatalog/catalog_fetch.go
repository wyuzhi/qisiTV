package modelcatalog

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"

	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/kernel"
)

type CatalogJSONError struct{ Cause error }

func (e CatalogJSONError) Error() string { return "模型服务返回的不是有效 JSON" }
func (e CatalogJSONError) Unwrap() error { return e.Cause }

type CatalogUpstreamRejectedError struct{}

func (CatalogUpstreamRejectedError) Error() string {
	return "模型服务返回失败，请检查渠道配置"
}

type catalogPayload struct {
	Data          []catalogPayloadItem         `json:"data"`
	Models        []catalogPayloadItem         `json:"models"`
	MediaProtocol *catalogPayloadMediaProtocol `json:"media_protocol"`
	Error         *catalogPayloadError         `json:"error"`
	Code          *int                         `json:"code"`
}

type catalogPayloadMediaProtocol struct {
	Version             string   `json:"version"`
	SupportedMediaTypes []string `json:"supported_media_types"`
}

type catalogPayloadError struct {
	Message string `json:"message"`
}

type catalogPayloadItem struct {
	ID                       string                   `json:"id"`
	Name                     string                   `json:"name"`
	DisplayName              string                   `json:"display_name"`
	ModelType                string                   `json:"model_type"`
	SupportedEndpointTypes   []string                 `json:"supported_endpoint_types"`
	InputModalities          []string                 `json:"input_modalities"`
	InputModalitiesCamel     []string                 `json:"inputModalities"`
	ReasoningEfforts         json.RawMessage          `json:"reasoning_efforts"`
	ReasoningEffortsCamel    json.RawMessage          `json:"reasoningEfforts"`
	DefaultParameters        catalogPayloadParameters `json:"default_parameters"`
	Options                  catalogPayloadOptions    `json:"options"`
	SupportsImages           *bool                    `json:"supports_images"`
	MinImages                *int                     `json:"min_images"`
	MaxImages                *int                     `json:"max_images"`
	ImageCapabilities        json.RawMessage          `json:"image_capabilities"`
	ImageCapabilitiesVersion string                   `json:"image_capabilities_version"`
	VideoCapabilities        json.RawMessage          `json:"video_capabilities"`
	VideoCapabilitiesVersion string                   `json:"video_capabilities_version"`
	VideoPricing             json.RawMessage          `json:"video_pricing"`
	Pricing                  json.RawMessage          `json:"pricing"`
	MediaCapabilities        json.RawMessage          `json:"media_capabilities"`
	MediaCapabilitiesVersion string                   `json:"media_capabilities_version"`
}

type catalogPayloadParameters struct {
	AspectRatio     string `json:"aspect_ratio"`
	DurationSeconds string `json:"duration_seconds"`
	Resolution      string `json:"resolution"`
}

type catalogPayloadOptions struct {
	AspectRatio     []ChannelModelCatalogOption `json:"aspect_ratio"`
	DurationSeconds []ChannelModelCatalogOption `json:"duration_seconds"`
	Resolution      []ChannelModelCatalogOption `json:"resolution"`
}

func NormalizeCatalogAPIFormat(apiFormat string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(apiFormat))
	if normalized == "" {
		normalized = "openai"
	}
	if normalized != "openai" && normalized != "gemini" && normalized != "likeai" {
		return "", kernel.BadAuthRequest("接口协议不支持拉取模型")
	}
	return normalized, nil
}

// CatalogBaseURL 是读取模型目录前对 Base URL 的整理；设置页展示目录地址也先过这一步。
func CatalogBaseURL(baseURL string) string {
	return channelurl.NormalizeBase(baseURL)
}

func ValidateCatalogRequest(baseURL, apiKey, apiFormat string) (string, string, string, error) {
	baseURL = CatalogBaseURL(baseURL)
	apiKey = strings.TrimSpace(apiKey)
	if baseURL == "" {
		return "", "", "", kernel.BadAuthRequest("请填写 Base URL")
	}
	if apiKey == "" {
		return "", "", "", kernel.BadAuthRequest("请填写 API Key")
	}
	normalizedFormat, err := NormalizeCatalogAPIFormat(apiFormat)
	if err != nil {
		return "", "", "", err
	}
	return baseURL, apiKey, normalizedFormat, nil
}

func LoadChannelModelCatalog(ctx context.Context, fetcher CatalogFetcher, baseURL, apiFormat, apiKey string, headers []ChannelHeader, extras CatalogExtraSource) ([]ChannelModelCatalogItem, error) {
	baseURL, apiKey, apiFormat, err := ValidateCatalogRequest(baseURL, apiKey, apiFormat)
	if err != nil {
		return nil, err
	}
	if fetcher == nil {
		return nil, CatalogFetchError{Cause: kernel.BadAuthRequest("模型服务地址无效")}
	}
	data, err := fetcher(ctx, baseURL, apiFormat, apiKey, headers)
	if err != nil {
		return nil, err
	}
	catalog, err := ParseChannelModelCatalog(data, apiFormat)
	if err != nil {
		return nil, err
	}
	catalog = OverlayCatalogVideoCapabilities(catalog)
	if extras != nil {
		catalog = MergeCatalogExtras(catalog, extras(baseURL, apiFormat, headers))
	}
	return catalog, nil
}

func ParseChannelModelCatalog(data []byte, apiFormat string) ([]ChannelModelCatalogItem, error) {
	apiFormat, err := NormalizeCatalogAPIFormat(apiFormat)
	if err != nil {
		return nil, err
	}
	if apiFormat == "likeai" {
		var payload struct {
			Code int `json:"code"`
			Data struct {
				Models []struct {
					Name string `json:"api_name"`
					Type string `json:"type"`
				} `json:"models"`
			} `json:"data"`
		}
		if err := json.Unmarshal(data, &payload); err != nil {
			return nil, CatalogJSONError{Cause: err}
		}
		if payload.Code != 200 {
			return nil, CatalogUpstreamRejectedError{}
		}
		if payload.Data.Models == nil {
			return nil, CatalogJSONError{Cause: errors.New("missing LikeAI models array")}
		}
		catalog := []ChannelModelCatalogItem{}
		seen := map[string]bool{}
		for _, model := range payload.Data.Models {
			name, kind := strings.TrimSpace(model.Name), strings.TrimSpace(model.Type)
			if kind == "chat" {
				kind = "text"
			}
			kind = NormalizeCatalogModelType(kind)
			if name == "" || kind == "" || seen[name] {
				continue
			}
			seen[name] = true
			catalog = append(catalog, ChannelModelCatalogItem{ID: name, DisplayName: name, ModelType: kind, SupportedEndpointTypes: []string{"likeai-" + kind}})
		}
		sort.Slice(catalog, func(i, j int) bool { return catalog[i].ID < catalog[j].ID })
		return catalog, nil
	}
	var payload catalogPayload
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, CatalogJSONError{Cause: err}
	}
	if payload.Error != nil && strings.TrimSpace(payload.Error.Message) != "" {
		return nil, CatalogUpstreamRejectedError{}
	}
	if payload.Code != nil && *payload.Code != 0 {
		return nil, CatalogUpstreamRejectedError{}
	}
	items := payload.Data
	fromGeminiCatalog := false
	if apiFormat == "gemini" {
		items = payload.Models
		fromGeminiCatalog = payload.Models != nil
		if len(items) == 0 && payload.Data != nil {
			items = payload.Data
			fromGeminiCatalog = false
		}
	} else if len(items) == 0 && payload.Models != nil {
		items = payload.Models
		fromGeminiCatalog = true
	}
	if items == nil {
		return nil, CatalogJSONError{Cause: errors.New("missing model catalog array")}
	}
	seen := make(map[string]bool, len(items))
	catalog := make([]ChannelModelCatalogItem, 0, len(items))
	for _, item := range items {
		name := strings.TrimPrefix(strings.TrimSpace(kernel.FirstNonEmpty(item.ID, item.Name)), "models/")
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		endpointTypes := NormalizeCatalogEndpointTypes(item.SupportedEndpointTypes)
		// Gemini 原生目录（models[]）本身不带 supported_endpoint_types，这里保留来源协议提示，
		// 让中转站 /v1beta 代理拉回的模型能默认匹配 Gemini 协议而非误走 OpenAI chat/completions。
		if len(endpointTypes) == 0 && fromGeminiCatalog {
			endpointTypes = []string{"gemini"}
		}
		entry := ChannelModelCatalogItem{
			ID:                     name,
			DisplayName:            strings.TrimSpace(item.DisplayName),
			ModelType:              NormalizeCatalogModelType(item.ModelType),
			SupportedEndpointTypes: endpointTypes,
			InputModalities:        NormalizeCatalogInputModalities(item.InputModalities, item.InputModalitiesCamel),
			ReasoningEfforts:       NormalizeCatalogReasoningEfforts(ParseCatalogReasoningEfforts(item.ReasoningEfforts), ParseCatalogReasoningEfforts(item.ReasoningEffortsCamel)),
			DefaultParameters: ChannelModelCatalogDefaultParameters{
				AspectRatio:     strings.TrimSpace(item.DefaultParameters.AspectRatio),
				DurationSeconds: strings.TrimSpace(item.DefaultParameters.DurationSeconds),
				Resolution:      strings.TrimSpace(item.DefaultParameters.Resolution),
			},
			Options: ChannelModelCatalogOptions{
				AspectRatio:     NormalizeCatalogOptions(item.Options.AspectRatio),
				DurationSeconds: NormalizeCatalogOptions(item.Options.DurationSeconds),
				Resolution:      NormalizeCatalogOptions(item.Options.Resolution),
			},
			SupportsImages:    item.SupportsImages,
			MinImages:         item.MinImages,
			MaxImages:         item.MaxImages,
			ImageCapabilities: item.ImageCapabilities,
			VideoCapabilities: item.VideoCapabilities,
			VideoPricing:      item.VideoPricing,
			Pricing:           item.Pricing,
			MediaCapabilities: item.MediaCapabilities,
		}
		if version := strings.TrimSpace(item.ImageCapabilitiesVersion); version != "" || len(item.ImageCapabilities) > 0 {
			copied := version
			entry.ImageCapabilitiesVersion = &copied
		}
		if version := strings.TrimSpace(item.VideoCapabilitiesVersion); version != "" || len(item.VideoCapabilities) > 0 {
			copied := version
			entry.VideoCapabilitiesVersion = &copied
		}
		if version := strings.TrimSpace(item.MediaCapabilitiesVersion); version != "" || len(item.MediaCapabilities) > 0 {
			copied := version
			entry.MediaCapabilitiesVersion = &copied
		}
		if payload.MediaProtocol != nil && strings.TrimSpace(payload.MediaProtocol.Version) == "managed-media-v1" {
			hasImageManaged := slices.Contains(payload.MediaProtocol.SupportedMediaTypes, "image") &&
				(entry.ModelType == "image" || entry.ImageCapabilitiesVersion != nil || len(item.ImageCapabilities) > 0)
			if entry.MediaCapabilitiesVersion != nil || len(item.MediaCapabilities) > 0 || hasImageManaged {
				entry.MediaProtocolVersion = "managed-media-v1"
			}
		}
		catalog = append(catalog, entry)
	}
	sort.Slice(catalog, func(left int, right int) bool {
		return catalog[left].ID < catalog[right].ID
	})
	return catalog, nil
}

func CatalogModelIDs(items []ChannelModelCatalogItem) []string {
	seen := make(map[string]bool, len(items))
	models := make([]string, 0, len(items))
	for _, item := range items {
		name := strings.TrimSpace(item.ID)
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		models = append(models, name)
	}
	sort.Strings(models)
	return models
}
