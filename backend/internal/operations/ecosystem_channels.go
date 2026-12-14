package operations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/modelcatalog"
	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/plugins"
	"qisitv/backend/internal/skills"
	"qisitv/backend/internal/workspace"
)

// EcosystemModelProbeRequest describes a model catalog probe against a third-party channel.
type EcosystemModelProbeRequest struct {
	ChannelID string `json:"channelId,omitempty"`
	BaseURL   string `json:"baseUrl"`
	APIKey    string `json:"apiKey,omitempty"`
	APIFormat string `json:"apiFormat,omitempty"`
}

// EcosystemHost exposes the narrow workspace/plugin/skill ports needed for
// open-ecosystem operations without depending on internal/app.
type EcosystemHost interface {
	LoadEffectiveModelConfig() (workspace.EffectiveModelConfig, workspace.ConfigHealth, error)
	SaveLocalModelConfigRevision(raw []byte, expectedRevision int64) (int64, error)
	Plugins() *plugins.Service
	Skills() *skills.Service
	ProbeChannelModels(ctx context.Context, userID string, req EcosystemModelProbeRequest) ([]modelcatalog.ChannelModelCatalogItem, error)
}

type channelDefaultsArgs struct {
	Assistant string `json:"assistant,omitempty"`
	Text      string `json:"text,omitempty"`
	Image     string `json:"image,omitempty"`
	Video     string `json:"video,omitempty"`
	Audio     string `json:"audio,omitempty"`
}

type channelUpsertArgs struct {
	ID            string               `json:"id,omitempty"`
	Name          string               `json:"name,omitempty"`
	BaseURL       string               `json:"baseUrl"`
	APIFormat     string               `json:"apiFormat,omitempty"`
	APIKey        string               `json:"apiKey,omitempty"`
	SecretKey     string               `json:"secretKey,omitempty"`
	Enabled       *bool                `json:"enabled,omitempty"`
	Models        []string             `json:"models,omitempty"`
	ModelProfiles []map[string]any     `json:"modelProfiles,omitempty"`
	CustomHeaders map[string]string    `json:"customHeaders,omitempty"`
	SetAsDefault  *channelDefaultsArgs `json:"setAsDefault,omitempty"`
}

var channelSlugPattern = regexp.MustCompile(`[^a-z0-9-]+`)

func slugifyChannelID(name, baseURL string) string {
	seed := strings.ToLower(strings.TrimSpace(name))
	if seed == "" {
		seed = strings.ToLower(strings.TrimSpace(baseURL))
		seed = strings.TrimPrefix(seed, "https://")
		seed = strings.TrimPrefix(seed, "http://")
		if idx := strings.IndexByte(seed, '/'); idx > 0 {
			seed = seed[:idx]
		}
	}
	slug := strings.Trim(channelSlugPattern.ReplaceAllString(seed, "-"), "-")
	if slug == "" || slug == beeftv.ChannelID {
		slug = "custom-channel"
	}
	if len(slug) > 48 {
		slug = strings.TrimRight(slug[:48], "-")
	}
	return slug
}

func sameURLOrigin(a, b string) bool {
	ua, errA := url.Parse(strings.TrimSpace(a))
	ub, errB := url.Parse(strings.TrimSpace(b))
	if errA != nil || errB != nil || ua.Scheme == "" || ub.Scheme == "" || ua.Host == "" || ub.Host == "" {
		return false
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) && strings.EqualFold(ua.Host, ub.Host)
}

func redactChannelForAgent(raw map[string]any) map[string]any {
	out := map[string]any{}
	for _, key := range []string{"id", "name", "apiFormat", "enabled", "models", "credentialRef", "scope"} {
		if val, ok := raw[key]; ok {
			out[key] = val
		}
	}
	if base, ok := raw["baseUrl"].(string); ok {
		if parsed, err := url.Parse(base); err == nil && parsed.Hostname() != "" {
			out["baseUrl"] = sanitizeURLForDisplay(base)
		}
	}
	if profiles, ok := raw["modelProfiles"]; ok {
		if sanitized := sanitizeChannelModelProfiles(profiles); len(sanitized) > 0 {
			out["modelProfiles"] = sanitized
		}
	}
	if s, ok := raw["apiKey"].(string); ok && strings.TrimSpace(s) != "" {
		out["hasApiKey"] = true
	} else {
		out["hasApiKey"] = false
	}
	if s, ok := raw["secretKey"].(string); ok && strings.TrimSpace(s) != "" {
		out["hasSecretKey"] = true
	}
	headerSlice, _ := raw["headers"].([]any)
	if len(headerSlice) == 0 {
		headerSlice, _ = raw["customHeaders"].([]any)
	}
	if len(headerSlice) > 0 {
		names := make([]string, 0, len(headerSlice))
		for _, item := range headerSlice {
			if m, ok := item.(map[string]any); ok {
				if n, _ := m["name"].(string); strings.TrimSpace(n) != "" {
					names = append(names, strings.TrimSpace(n))
				}
			}
		}
		if len(names) > 0 {
			out["customHeaderNames"] = names
		}
	}
	return out
}

func sanitizeURLForDisplay(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return trimmed
	}
	parsed.User = nil
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return strings.TrimRight(parsed.String(), "/")
}

func uniqueChannelSlug(base string, channels []any) string {
	used := map[string]bool{}
	for _, item := range channels {
		if m, ok := item.(map[string]any); ok {
			if id := strings.ToLower(strings.TrimSpace(fmt.Sprint(m["id"]))); id != "" && id != "<nil>" {
				used[id] = true
			}
		}
	}
	candidate := base
	for i := 2; used[strings.ToLower(candidate)] || strings.EqualFold(candidate, beeftv.ChannelID); i++ {
		candidate = fmt.Sprintf("%s-%d", base, i)
	}
	return candidate
}

func channelHasStoredSecrets(raw map[string]any) bool {
	if raw == nil {
		return false
	}
	if s, _ := raw["apiKey"].(string); strings.TrimSpace(s) != "" {
		return true
	}
	if s, _ := raw["secretKey"].(string); strings.TrimSpace(s) != "" {
		return true
	}
	if h, _ := raw["headers"].([]any); len(h) > 0 {
		return true
	}
	if h, _ := raw["customHeaders"].([]any); len(h) > 0 {
		return true
	}
	return false
}

func registerEcosystemOps(r *Registry) {
	registerEcosystemChannelOps(r)
	registerEcosystemPluginAndSkillOps(r)
}

func registerEcosystemChannelOps(r *Registry) {
	r.Register(Op{
		ID:              "workspace.channel.list",
		Category:        "workspace",
		Summary:         "查看已配置模型渠道（已脱敏）、默认模型、可用协议插件列表及联网搜索状态",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params:          json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		Handler: func(ctx *Context, _ json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil {
				return nil, Unsupported("ecosystem_unavailable", "当前工作区未启用渠道管理能力")
			}
			effective, _, err := ctx.Ecosystem.LoadEffectiveModelConfig()
			if err != nil {
				return nil, mapDomainError(err)
			}
			channelsOut := []map[string]any{}
			if list, ok := effective.Config["channels"].([]any); ok {
				for _, item := range list {
					if m, ok := item.(map[string]any); ok {
						channelsOut = append(channelsOut, redactChannelForAgent(m))
					}
				}
			}
			defaults := map[string]any{
				"assistantModel": effective.Config["assistantModel"],
				"textModel":      effective.Config["textModel"],
				"imageModel":     effective.Config["imageModel"],
				"videoModel":     effective.Config["videoModel"],
				"audioModel":     effective.Config["audioModel"],
			}
			protocols := []map[string]any{}
			if ps := ctx.Ecosystem.Plugins(); ps != nil {
				for _, item := range ps.ProviderCatalog("user.custom-channel", "", false) {
					protocols = append(protocols, map[string]any{
						"id":           item.ID,
						"label":        item.Name,
						"capabilities": item.Categories,
						"baseUrl":      sanitizeURLForDisplay(item.BaseURL),
					})
				}
			}
			res := map[string]any{
				"revision":  effective.Revision,
				"defaults":  defaults,
				"channels":  channelsOut,
				"protocols": protocols,
			}
			if ctx.WebSearch != nil {
				if wsPub, wsErr := ctx.WebSearch.PublicConfig(); wsErr == nil {
					res["webSearch"] = wsPub
				}
			}
			return res, nil
		},
	})

	r.Register(Op{
		ID:              "workspace.channel.probe",
		Category:        "workspace",
		Summary:         "按协议计算请求地址并探测第三方模型渠道的可用模型列表（不写入配置、不回显密钥）",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"channelId": {"type": "string", "description": "可选：探测已有渠道时可填 channelId 以同源复用已存密钥（此时 baseUrl 可省略）"},
				"baseUrl": {"type": "string", "description": "第三方服务 Base URL（传 channelId 时可省略）"},
				"apiFormat": {"type": "string", "description": "渠道协议格式（如 openai / anthropic / gemini，默认 openai）"},
				"apiKey": {"type": "string", "description": "可选 API Key（不会写入磁盘也不回显）"},
				"fetchModels": {"type": "boolean", "description": "是否实际请求上游 /models 接口探测可用模型，默认 true"}
			},
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil {
				return nil, Unsupported("ecosystem_unavailable", "当前工作区未启用渠道探测能力")
			}
			var args struct {
				ChannelID   string `json:"channelId,omitempty"`
				BaseURL     string `json:"baseUrl,omitempty"`
				APIFormat   string `json:"apiFormat,omitempty"`
				APIKey      string `json:"apiKey,omitempty"`
				FetchModels *bool  `json:"fetchModels,omitempty"`
			}
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			channelID := strings.TrimSpace(args.ChannelID)
			baseURL := strings.TrimSpace(args.BaseURL)
			apiFormat := strings.TrimSpace(args.APIFormat)
			apiKey := strings.TrimSpace(args.APIKey)
			if channelID != "" && channelID != beeftv.ChannelID {
				if effective, _, loadErr := ctx.Ecosystem.LoadEffectiveModelConfig(); loadErr == nil {
					if list, ok := effective.Config["channels"].([]any); ok {
						for _, item := range list {
							m, ok := item.(map[string]any)
							if !ok || strings.TrimSpace(fmt.Sprint(m["id"])) != channelID {
								continue
							}
							storedBase := strings.TrimSpace(fmt.Sprint(m["baseUrl"]))
							if storedBase == "<nil>" {
								storedBase = ""
							}
							if baseURL == "" {
								baseURL = storedBase
							}
							if apiFormat == "" {
								if sf, _ := m["apiFormat"].(string); strings.TrimSpace(sf) != "" {
									apiFormat = strings.TrimSpace(sf)
								}
							}
							if apiKey == "" {
								if storedKey, _ := m["apiKey"].(string); strings.TrimSpace(storedKey) != "" {
									// Never forward a saved channel's key to a different origin.
									if storedBase != "" && !sameURLOrigin(baseURL, storedBase) {
										return nil, PermissionDenied("channel_origin_mismatch", "探测地址与已保存渠道的域名不一致，已拒绝复用该渠道密钥")
									}
									apiKey = strings.TrimSpace(storedKey)
								}
							}
							break
						}
					}
				}
			}
			if baseURL == "" {
				return nil, InvalidArg("base_url_required", "必须提供 baseUrl 或有效的已保存 channelId")
			}
			parsed, err := outbound.ValidateCustomRelayURL(baseURL)
			if err != nil {
				return nil, InvalidArg("invalid_base_url", err.Error())
			}
			if parsed.RawQuery != "" {
				return nil, InvalidArg("invalid_base_url", "渠道地址不能包含查询参数")
			}
			if apiFormat == "" {
				apiFormat = "openai"
			}
			normalizedBase := modelcatalog.CatalogBaseURL(baseURL)
			catalogURL := ""
			if format, err := modelcatalog.NormalizeCatalogAPIFormat(apiFormat); err == nil {
				catalogURL = generation.ChannelCatalogURL(normalizedBase, format)
			}
			textURLs := map[string]string{}
			for _, proto := range []string{"chat-completion", "responses", "claude-api"} {
				if u := generation.TextRequestURLFor(normalizedBase, apiFormat, proto); u != "" {
					textURLs[proto] = u
				}
			}
			out := map[string]any{
				"baseUrl":     baseURL,
				"apiFormat":   apiFormat,
				"requestUrls": map[string]any{"catalog": catalogURL, "text": textURLs},
			}
			shouldFetch := args.FetchModels == nil || *args.FetchModels
			if shouldFetch {
				models, err := ctx.Ecosystem.ProbeChannelModels(ctx.Context, ctx.UserID, EcosystemModelProbeRequest{
					ChannelID: channelID,
					BaseURL:   baseURL,
					APIKey:    apiKey,
					APIFormat: apiFormat,
				})
				if err != nil {
					opErr := AsError(mapDomainError(err))
					out["probeError"] = map[string]any{"reason": opErr.Reason, "message": opErr.Message}
				} else {
					if len(models) > 120 {
						out["totalModels"] = len(models)
						models = models[:120]
					}
					out["models"] = models
				}
			}
			return out, nil
		},
	})

	r.Register(Op{
		ID:              "workspace.channel.upsert",
		Category:        "workspace",
		Summary:         "增量新增或更新单个第三方模型渠道（自动保留其他渠道与已有密钥，绝不回显明文密钥；内置助手需用户确认）",
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"id": {"type": "string", "description": "渠道 ID（留空则按名称或域名自动生成）"},
				"name": {"type": "string", "description": "展示名称，如 DeepSeek 官方"},
				"baseUrl": {"type": "string", "description": "第三方服务 Base URL"},
				"apiFormat": {"type": "string", "description": "基础格式：openai / claude / gemini（兼容 anthropic），默认 openai"},
				"apiKey": {"type": "string", "description": "API Key（更新已有渠道时留空则保留原密钥）"},
				"secretKey": {"type": "string", "description": "可选 Secret Key（如火山/腾讯 AK+SK 协议）"},
				"enabled": {"type": "boolean", "description": "是否启用，默认 true"},
				"models": {"type": "array", "items": {"type": "string"}, "description": "模型 ID 列表"},
				"modelProfiles": {"type": "array", "items": {"type": "object"}, "description": "可选：逐模型能力与协议映射 [{model, capability, protocol, displayName}]"},
				"customHeaders": {"type": "object", "additionalProperties": {"type": "string"}, "description": "可选自定义请求头"},
				"setAsDefault": {
					"type": "object",
					"properties": {
						"assistant": {"type": "string", "description": "设为默认内置创作助手模型的模型 ID"},
						"text": {"type": "string", "description": "设为默认文本/脚本模型的模型 ID"},
						"image": {"type": "string", "description": "设为默认生图模型的模型 ID"},
						"video": {"type": "string", "description": "设为默认生视频模型的模型 ID"},
						"audio": {"type": "string", "description": "设为默认配音/音频模型的模型 ID"}
					},
					"additionalProperties": false
				}
			},
			"required": ["baseUrl"],
			"additionalProperties": false
		}`),
		Handler: opWorkspaceChannelUpsert,
	})
}

func opWorkspaceChannelUpsert(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.Ecosystem == nil {
		return nil, Unsupported("ecosystem_unavailable", "当前工作区未启用渠道管理能力")
	}
	var args channelUpsertArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	baseURL := strings.TrimRight(strings.TrimSpace(args.BaseURL), "/")
	if baseURL == "" {
		return nil, InvalidArg("base_url_required", "baseUrl 不能为空")
	}
	parsedBase, err := outbound.ValidateCustomRelayURL(baseURL)
	if err != nil {
		return nil, InvalidArg("invalid_base_url", err.Error())
	}
	if parsedBase.RawQuery != "" || parsedBase.User != nil {
		return nil, InvalidArg("invalid_base_url", "渠道 baseUrl 不能包含查询参数或内嵌账号密码，请使用 apiKey/customHeaders 字段传递")
	}
	explicitID := strings.TrimSpace(args.ID)
	if strings.EqualFold(explicitID, beeftv.ChannelID) {
		return nil, PermissionDenied("managed_channel_protected", "不能通过自定义渠道工具覆盖 BeefTV 官方算力渠道")
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "workspace.channel.upsert", raw); err != nil {
		return nil, err
	}

	var savedRevision int64
	var savedChannel map[string]any
	var savedDefaults map[string]any
	for attempt := 0; attempt < 2; attempt++ {
		effective, _, err := ctx.Ecosystem.LoadEffectiveModelConfig()
		if err != nil {
			return nil, mapDomainError(err)
		}
		cfg := effective.Config
		if cfg == nil {
			cfg = map[string]any{}
		}
		channels, _ := cfg["channels"].([]any)
		var existing map[string]any
		existingIdx := -1
		channelID := explicitID
		if channelID != "" {
			for idx, item := range channels {
				m, ok := item.(map[string]any)
				if ok && strings.TrimSpace(fmt.Sprint(m["id"])) == channelID {
					existing = m
					existingIdx = idx
					break
				}
			}
		} else {
			channelID = uniqueChannelSlug(slugifyChannelID(args.Name, baseURL), channels)
		}
		originChanged := false
		if existing != nil {
			storedBase := strings.TrimSpace(fmt.Sprint(existing["baseUrl"]))
			if storedBase == "<nil>" {
				storedBase = ""
			}
			if storedBase != "" && !sameURLOrigin(baseURL, storedBase) {
				originChanged = true
				if channelHasStoredSecrets(existing) && strings.TrimSpace(args.APIKey) == "" {
					return nil, PermissionDenied("channel_origin_mismatch", "修改渠道域名时不能沿用原域名的密钥或请求头，请重新提供新域名的 API Key")
				}
			}
		}
		next := map[string]any{}
		for k, v := range existing {
			if originChanged && (k == "apiKey" || k == "secretKey" || k == "headers" || k == "customHeaders") {
				continue
			}
			next[k] = v
		}
		delete(next, "customHeaders")
		next["id"] = channelID
		if name := strings.TrimSpace(args.Name); name != "" {
			next["name"] = name
		} else if _, hasName := next["name"]; !hasName {
			next["name"] = channelID
		}
		next["baseUrl"] = baseURL
		if format := normalizeChannelUpsertAPIFormat(args.APIFormat); format != "" {
			next["apiFormat"] = format
		} else if existingFmt, _ := next["apiFormat"].(string); strings.TrimSpace(existingFmt) != "" {
			next["apiFormat"] = normalizeChannelUpsertAPIFormat(existingFmt)
		} else {
			next["apiFormat"] = "openai"
		}
		effectiveAPIFormat, _ := next["apiFormat"].(string)
		if args.Enabled != nil {
			next["enabled"] = *args.Enabled
		} else if _, hasEnabled := next["enabled"]; !hasEnabled {
			next["enabled"] = true
		}
		if key := strings.TrimSpace(args.APIKey); key != "" {
			next["apiKey"] = key
		}
		if secret := strings.TrimSpace(args.SecretKey); secret != "" {
			next["secretKey"] = secret
		}
		mergedModels, mergedProfiles := reconcileChannelUpsertModels(next, args, effectiveAPIFormat)
		next["models"] = mergedModels
		if len(mergedProfiles) > 0 {
			next["modelProfiles"] = mergedProfiles
		}
		if len(args.CustomHeaders) > 0 {
			headers := make([]outbound.OutboundHeader, 0, len(args.CustomHeaders))
			for k, v := range args.CustomHeaders {
				headers = append(headers, outbound.OutboundHeader{Name: k, Value: v})
			}
			normalizedHeaders, hErr := outbound.NormalizeOutboundHeaders(headers)
			if hErr != nil {
				return nil, InvalidArg("invalid_custom_headers", hErr.Error())
			}
			headerList := make([]any, 0, len(normalizedHeaders))
			for _, h := range normalizedHeaders {
				headerList = append(headerList, map[string]any{"name": h.Name, "value": h.Value})
			}
			next["headers"] = headerList
		}
		if existingIdx >= 0 {
			channels[existingIdx] = next
		} else {
			channels = append(channels, next)
		}
		cfg["channels"] = channels
		if args.SetAsDefault != nil {
			if m := strings.TrimSpace(args.SetAsDefault.Assistant); m != "" {
				cfg["assistantModel"] = channelID + "::" + m
			}
			if m := strings.TrimSpace(args.SetAsDefault.Text); m != "" {
				cfg["textModel"] = channelID + "::" + m
			}
			if m := strings.TrimSpace(args.SetAsDefault.Image); m != "" {
				cfg["imageModel"] = channelID + "::" + m
			}
			if m := strings.TrimSpace(args.SetAsDefault.Video); m != "" {
				cfg["videoModel"] = channelID + "::" + m
			}
			if m := strings.TrimSpace(args.SetAsDefault.Audio); m != "" {
				cfg["audioModel"] = channelID + "::" + m
			}
		}
		encoded, err := json.Marshal(cfg)
		if err != nil {
			return nil, mapDomainError(err)
		}
		rev, saveErr := ctx.Ecosystem.SaveLocalModelConfigRevision(encoded, effective.Revision)
		if errors.Is(saveErr, workspace.ErrProviderConfigRevisionConflict) && attempt == 0 {
			continue
		}
		if saveErr != nil {
			return nil, mapDomainError(saveErr)
		}
		savedRevision = rev
		savedChannel = redactChannelForAgent(next)
		savedDefaults = map[string]any{
			"assistantModel": cfg["assistantModel"],
			"textModel":      cfg["textModel"],
			"imageModel":     cfg["imageModel"],
			"videoModel":     cfg["videoModel"],
			"audioModel":     cfg["audioModel"],
		}
		break
	}
	return map[string]any{
		"revision": savedRevision,
		"channel":  savedChannel,
		"defaults": savedDefaults,
	}, nil
}

func normalizeChannelUpsertAPIFormat(raw string) string {
	trimmed := strings.TrimSpace(raw)
	switch strings.ToLower(trimmed) {
	case "":
		return ""
	case "anthropic", "claude":
		return "claude"
	case "gemini":
		return "gemini"
	case "openai":
		return "openai"
	default:
		return trimmed
	}
}

func defaultChannelProtocolForCapability(capability, apiFormat string) string {
	switch strings.ToLower(strings.TrimSpace(capability)) {
	case "image":
		if strings.EqualFold(strings.TrimSpace(apiFormat), "gemini") {
			return "gemini-image"
		}
		return "openai-image"
	case "video":
		if strings.EqualFold(strings.TrimSpace(apiFormat), "gemini") {
			return "gemini-veo"
		}
		return "newapi"
	case "audio":
		return "openai-audio"
	case "text":
		switch strings.ToLower(strings.TrimSpace(apiFormat)) {
		case "claude", "anthropic":
			return "claude-api"
		case "gemini":
			return "gemini-generate-content"
		default:
			return "chat-completion"
		}
	default:
		return ""
	}
}

var allowedChannelModelProfileFields = map[string]bool{
	"model":                    true,
	"displayName":              true,
	"description":              true,
	"icon":                     true,
	"capability":               true,
	"protocol":                 true,
	"protocolPending":          true,
	"pricing":                  true,
	"contextWindow":            true,
	"maxTokens":                true,
	"inputModalities":          true,
	"referenceMediaTransport":  true,
	"authType":                 true,
	"capabilityConfig":         true,
	"capabilitySource":         true,
	"imageCapabilitiesVersion": true,
	"videoCapabilitiesVersion": true,
	"mediaCapabilities":        true,
	"mediaCapabilitiesVersion": true,
	"mediaProtocolVersion":     true,
	"videoPricing":             true,
	"defaultOptions":           true,
}

func stripSensitiveProfileValues(val any, depth int) any {
	if depth >= maxMCPArgDepth {
		return nil
	}
	switch typed := val.(type) {
	case map[string]any:
		out := make(map[string]any, len(typed))
		for k, v := range typed {
			lower := strings.ToLower(strings.TrimSpace(k))
			if lower == "headers" || lower == "customheaders" || isSensitiveMCPArgKey(k) {
				continue
			}
			out[k] = stripSensitiveProfileValues(v, depth+1)
		}
		return out
	case []any:
		out := make([]any, 0, len(typed))
		for _, item := range typed {
			out = append(out, stripSensitiveProfileValues(item, depth+1))
		}
		return out
	default:
		return val
	}
}

func sanitizeChannelModelProfile(raw map[string]any) (map[string]any, string, bool) {
	if raw == nil {
		return nil, "", false
	}
	modelID, _ := raw["model"].(string)
	modelID = strings.TrimSpace(modelID)
	if modelID == "" {
		return nil, "", false
	}
	cleaned := make(map[string]any, len(raw))
	for k, v := range raw {
		if !allowedChannelModelProfileFields[k] {
			continue
		}
		cleaned[k] = stripSensitiveProfileValues(v, 0)
	}
	cleaned["model"] = modelID
	if capStr, ok := cleaned["capability"].(string); ok {
		capStr = strings.ToLower(strings.TrimSpace(capStr))
		if capStr != "" {
			cleaned["capability"] = capStr
		} else {
			delete(cleaned, "capability")
		}
	}
	if protoStr, ok := cleaned["protocol"].(string); ok {
		protoStr = strings.TrimSpace(protoStr)
		if protoStr != "" {
			cleaned["protocol"] = protoStr
		} else {
			delete(cleaned, "protocol")
		}
	}
	return cleaned, modelID, true
}

func sanitizeChannelModelProfiles(raw any) []any {
	var items []map[string]any
	switch typed := raw.(type) {
	case []map[string]any:
		items = typed
	case []any:
		for _, item := range typed {
			if m, ok := item.(map[string]any); ok {
				items = append(items, m)
			}
		}
	default:
		return nil
	}
	out := make([]any, 0, len(items))
	for _, item := range items {
		if cleaned, _, ok := sanitizeChannelModelProfile(item); ok {
			out = append(out, cleaned)
		}
	}
	return out
}

func explicitDefaultCapabilitiesForModel(defaults *channelDefaultsArgs) []struct {
	modelID    string
	capability string
} {
	if defaults == nil {
		return nil
	}
	pairs := []struct {
		modelID    string
		capability string
	}{
		{strings.TrimSpace(defaults.Assistant), "text"},
		{strings.TrimSpace(defaults.Text), "text"},
		{strings.TrimSpace(defaults.Image), "image"},
		{strings.TrimSpace(defaults.Video), "video"},
		{strings.TrimSpace(defaults.Audio), "audio"},
	}
	out := make([]struct {
		modelID    string
		capability string
	}, 0, len(pairs))
	for _, pair := range pairs {
		if pair.modelID != "" {
			out = append(out, pair)
		}
	}
	return out
}

func reconcileChannelUpsertModels(existing map[string]any, args channelUpsertArgs, apiFormat string) ([]any, []any) {
	modelIDs := make([]string, 0)
	seenModels := map[string]bool{}
	addModel := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || seenModels[trimmed] {
			return
		}
		seenModels[trimmed] = true
		modelIDs = append(modelIDs, trimmed)
	}
	if len(args.Models) > 0 {
		for _, m := range args.Models {
			addModel(m)
		}
	} else if existingModels, ok := existing["models"].([]any); ok {
		for _, raw := range existingModels {
			if s, ok := raw.(string); ok {
				addModel(s)
			}
		}
	}
	for _, p := range args.ModelProfiles {
		if m, ok := p["model"].(string); ok {
			addModel(m)
		}
	}
	defaultCaps := explicitDefaultCapabilitiesForModel(args.SetAsDefault)
	defaultCapByModel := map[string]string{}
	for _, pair := range defaultCaps {
		addModel(pair.modelID)
		if _, exists := defaultCapByModel[pair.modelID]; !exists {
			defaultCapByModel[pair.modelID] = pair.capability
		}
	}

	channelInterfaceType, _ := existing["interfaceType"].(string)
	channelInterfaceType = strings.TrimSpace(channelInterfaceType)

	profilesByModel := map[string]map[string]any{}
	profileOrder := make([]string, 0)
	putProfile := func(cleaned map[string]any, modelID string, fillDefaultProtocol bool) {
		if fillDefaultProtocol && channelInterfaceType == "" {
			capStr, _ := cleaned["capability"].(string)
			protoStr, _ := cleaned["protocol"].(string)
			if capStr != "" && protoStr == "" {
				if defProto := defaultChannelProtocolForCapability(capStr, apiFormat); defProto != "" {
					cleaned["protocol"] = defProto
				}
			}
		}
		if _, exists := profilesByModel[modelID]; !exists {
			profileOrder = append(profileOrder, modelID)
		}
		profilesByModel[modelID] = cleaned
	}

	// Preserve existing profiles without overwriting their capability or empty protocol
	// (an empty protocol intentionally defers to the channel's interfaceType/apiFormat).
	if existingProfiles, ok := existing["modelProfiles"].([]any); ok {
		for _, item := range existingProfiles {
			if m, ok := item.(map[string]any); ok {
				if cleaned, modelID, ok := sanitizeChannelModelProfile(m); ok {
					putProfile(cleaned, modelID, false)
				}
			}
		}
	}
	// Apply explicitly supplied modelProfiles from the upsert call.
	for _, p := range args.ModelProfiles {
		if cleaned, modelID, ok := sanitizeChannelModelProfile(p); ok {
			if _, hasCap := cleaned["capability"]; !hasCap {
				if explicitCap, ok := defaultCapByModel[modelID]; ok {
					cleaned["capability"] = explicitCap
				}
			}
			putProfile(cleaned, modelID, true)
		}
	}
	// Only synthesize profiles for models whose capability is explicitly declared
	// via setAsDefault, or for unprofiled models on pure text-only Claude/Anthropic
	// channels (Anthropic Messages is strictly a text protocol, never image/video/audio).
	for _, pair := range defaultCaps {
		if _, exists := profilesByModel[pair.modelID]; exists {
			continue
		}
		entry := map[string]any{
			"model":      pair.modelID,
			"capability": pair.capability,
		}
		putProfile(entry, pair.modelID, true)
	}
	if apiFormat == "claude" && channelInterfaceType == "" {
		for _, modelID := range modelIDs {
			if _, exists := profilesByModel[modelID]; exists {
				continue
			}
			entry := map[string]any{
				"model":      modelID,
				"capability": "text",
			}
			putProfile(entry, modelID, true)
		}
	}

	modelsOut := make([]any, 0, len(modelIDs))
	for _, m := range modelIDs {
		modelsOut = append(modelsOut, m)
	}
	profilesOut := make([]any, 0, len(profileOrder))
	for _, modelID := range profileOrder {
		if len(seenModels) > 0 && !seenModels[modelID] {
			continue
		}
		if p, ok := profilesByModel[modelID]; ok {
			profilesOut = append(profilesOut, p)
		}
	}
	return modelsOut, profilesOut
}
