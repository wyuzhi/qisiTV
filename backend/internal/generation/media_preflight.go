package generation

import (
	"context"
	"fmt"
	"net/url"
	"sort"
	"strings"

	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/protocol"
)

// BuiltinPassthroughMediaSchemes lists custom URI schemes supported by built-in
// generation protocols (Volcengine Ark / Seedance compatible video).
func BuiltinPassthroughMediaSchemes() []string {
	return []string{"asset"}
}

// AllowedPassthroughMediaSchemes returns the deduplicated union of built-in
// passthrough schemes and currently enabled plugin protocol schemes.
func AllowedPassthroughMediaSchemes(registry *protocol.Registry) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, 4)
	add := func(raw string) {
		scheme := strings.ToLower(strings.TrimSpace(raw))
		scheme = strings.TrimSuffix(scheme, "://")
		scheme = strings.TrimSuffix(scheme, ":")
		if scheme == "" {
			return
		}
		if _, dup := seen[scheme]; dup {
			return
		}
		seen[scheme] = struct{}{}
		out = append(out, scheme)
	}
	for _, scheme := range BuiltinPassthroughMediaSchemes() {
		add(scheme)
	}
	if registry != nil {
		for _, meta := range registry.List("", "", false) {
			for _, scheme := range meta.PassthroughMediaSchemes {
				add(scheme)
			}
		}
	}
	sort.Strings(out)
	return out
}

func protocolPassthroughSchemesFor(ctx context.Context, cfg Config) []string {
	if managedConnection(cfg) || supportsManagedMediaEnvelope(cfg) {
		return nil
	}
	iface := model.ChannelInterfaceType(strings.TrimSpace(cfg.InterfaceType))
	if model.IsVolcengineArkVideoProtocol(iface) || iface == "seedance-videos-compatible" {
		return BuiltinPassthroughMediaSchemes()
	}
	if adapter, ok := ProtocolAdapterForContext(EnsureOfficialProtocolAdapter(ctx, cfg.InterfaceType), cfg.InterfaceType); ok {
		meta := adapter.Metadata()
		if !meta.Enabled || strings.TrimSpace(meta.UnavailableReason) != "" {
			return nil
		}
		return meta.PassthroughMediaSchemes
	}
	return nil
}

func stringSliceContainsFold(values []string, target string) bool {
	want := strings.TrimSpace(target)
	if want == "" {
		return false
	}
	for _, value := range values {
		if strings.EqualFold(strings.TrimSpace(value), want) {
			return true
		}
	}
	return false
}

func validateProviderAssetBinding(ref *ProviderAssetRef, iface string, modelName string) string {
	if ref == nil {
		return ""
	}
	if len(ref.Protocols) > 0 && !stringSliceContainsFold(ref.Protocols, iface) {
		return "仅支持在对应渠道的兼容模型下使用，请切回对应模型或改用本地素材"
	}
	if len(ref.Models) > 0 && !stringSliceContainsFold(ref.Models, modelName) {
		return "不支持当前所选模型，请切回对应渠道的兼容模型或改用本地素材"
	}
	return ""
}

// ValidateProviderAssetReference is the single source of truth for validating
// custom-scheme external provider media references against the target channel,
// protocol adapter, and model across task admission and assistant proposals.
func ValidateProviderAssetReference(ctx context.Context, cfg Config, label string, rawURL string, ref *ProviderAssetRef) error {
	trimmedRaw := strings.TrimSpace(rawURL)
	trimmedRef := ""
	if ref != nil {
		trimmedRef = strings.TrimSpace(ref.URI)
	}
	if trimmedRaw != "" && trimmedRef != "" && trimmedRaw != trimmedRef {
		return &kernel.AppError{
			Status:  400,
			Code:    400,
			Reason:  "invalid_external_asset_uri",
			Message: fmt.Sprintf("%s 的外部素材标识不一致，请重新从素材库选择", label),
		}
	}
	uri := trimmedRaw
	if uri == "" {
		uri = trimmedRef
	}
	scheme := protocol.CustomMediaURIScheme(uri)
	if scheme == "" {
		if ref != nil {
			return &kernel.AppError{
				Status:  400,
				Code:    400,
				Reason:  "invalid_external_asset_uri",
				Message: fmt.Sprintf("%s 的外部素材标识格式无效，请重新从素材库选择", label),
			}
		}
		return nil
	}
	allowedSchemes := protocolPassthroughSchemesFor(ctx, cfg)
	if !stringSliceContainsFold(allowedSchemes, scheme) {
		return &kernel.AppError{
			Status:  400,
			Code:    400,
			Reason:  "unsupported_external_asset_uri",
			Message: fmt.Sprintf("%s 使用了外部素材标识（%s://），当前模型渠道不支持该来源，请切回对应渠道或改用本地素材", label, scheme),
		}
	}
	if !protocol.MatchesPassthroughMediaURI(uri, allowedSchemes) {
		return &kernel.AppError{
			Status:  400,
			Code:    400,
			Reason:  "invalid_external_asset_uri",
			Message: fmt.Sprintf("%s 的外部素材标识格式无效，请重新从素材库选择", label),
		}
	}
	if bindingErr := validateProviderAssetBinding(ref, cfg.InterfaceType, cfg.Model); bindingErr != "" {
		return &kernel.AppError{
			Status:  400,
			Code:    400,
			Reason:  "unsupported_external_asset_uri",
			Message: fmt.Sprintf("%s %s", label, bindingErr),
		}
	}
	return nil
}

func protocolAllowsPassthroughMedia(ctx context.Context, input Input, media Media) bool {
	rawURL := strings.TrimSpace(media.URL)
	schemes := protocolPassthroughSchemesFor(ctx, input.Config)
	if !protocol.MatchesPassthroughMediaURI(rawURL, schemes) {
		return false
	}
	return validateProviderAssetBinding(media.ProviderAsset, input.Config.InterfaceType, input.Config.Model) == ""
}

func validateCustomExternalMediaURIs(ctx context.Context, input Input) error {
	groups := []struct {
		label string
		items []Media
	}{
		{"参考图片", input.ReferenceImages},
		{"参考视频", input.ReferenceVideos},
		{"参考音频", input.ReferenceAudios},
	}
	if input.Mask != nil {
		groups = append(groups, struct {
			label string
			items []Media
		}{"遮罩", []Media{*input.Mask}})
	}
	for _, group := range groups {
		for i, media := range group.items {
			if strings.HasPrefix(media.StorageKey, "resource:") {
				continue
			}
			label := fmt.Sprintf("%s %d", group.label, i+1)
			if err := ValidateProviderAssetReference(ctx, input.Config, label, media.URL, media.ProviderAsset); err != nil {
				return err
			}
		}
	}
	return nil
}

// ValidateMediaTransport uses the same installed contract as execution, without
// reading file bytes, uploading anything, or creating a provider task.
func ValidateMediaTransport(ctx context.Context, input Input) error {
	if err := validateCustomExternalMediaURIs(ctx, input); err != nil {
		return err
	}
	if managedConnection(input.Config) || ((input.Mode == "image" || input.Mode == "video" || input.Mode == "audio") && supportsManagedMediaEnvelope(input.Config)) {
		return nil
	}
	for kind, transport := range input.Config.ReferenceMediaTransport {
		if (kind != "image" && kind != "video" && kind != "audio") || (transport != "" && transport != "auto" && transport != "inline" && transport != "url" && transport != "link") {
			return &kernel.AppError{Status: 400, Code: 400, Reason: "invalid_reference_transport", Message: "参考素材传输方式无效，请重新选择"}
		}
	}
	if err := validateBytePlusVideoTransport(ctx, input); err != nil {
		return err
	}
	policy := MediaHydrationPolicyFor(ctx, input)
	runtime, _ := RuntimeFromContext(ctx)
	var storageChecked, storageEnabled bool
	var blocked []string
	var required []map[string]any
	groups := []struct {
		label string
		kind  string
		items []Media
	}{
		{"参考图片", "image", input.ReferenceImages}, {"参考视频", "video", input.ReferenceVideos}, {"参考音频", "audio", input.ReferenceAudios},
	}
	if input.Mask != nil {
		groups = append(groups, struct {
			label string
			kind  string
			items []Media
		}{"遮罩", "image", []Media{*input.Mask}})
	}
	for _, group := range groups {
		kind := group.kind
		if group.label == "遮罩" {
			kind = "mask"
		}
		groupPolicy := mediaPolicyForKind(ctx, input, kind, policy)
		if !groupPolicy.RequireURL || groupPolicy.KeepLocal {
			continue
		}
		for i, media := range group.items {
			if !strings.HasPrefix(media.StorageKey, "resource:") && protocolAllowsPassthroughMedia(ctx, input, media) {
				continue
			}
			if group.kind == "video" && isBytePlusVideoInput(input) && !strings.HasPrefix(media.StorageKey, "resource:") {
				continue // The BytePlus check also accepts asset:// identifiers.
			}
			if strings.HasPrefix(media.StorageKey, "resource:") {
				if runtime.Resources != nil && !runtime.Resources.LocalMode() {
					continue // Hosted resources are resolved by the owned resource port.
				}
				if !groupPolicy.ManualURL && runtime.ReferenceStorage != nil {
					if !storageChecked {
						var err error
						storageEnabled, err = runtime.ReferenceStorage.Enabled()
						if err != nil {
							return kernel.WrapAppError(500, "参考素材对象存储配置无法读取，请检查存储设置", err)
						}
						storageChecked = true
					}
					if storageEnabled {
						continue
					}
				}
			} else if address, err := url.Parse(strings.TrimSpace(media.URL)); err == nil && address.Scheme == "https" && address.Hostname() != "" && address.User == nil {
				continue
			}
			blocked = append(blocked, fmt.Sprintf("%s %d", group.label, i+1))
			required = append(required, map[string]any{"kind": group.kind, "index": i, "mask": group.label == "遮罩"})
		}
	}
	if len(blocked) == 0 {
		return nil
	}
	return &kernel.AppError{Status: 400, Code: 400, Reason: "reference_media_requires_url", Details: map[string]any{"requiredReferences": required}, Message: "当前渠道需要在线素材链接：" + strings.Join(blocked, "、") + "无法直接读取。请替换为可访问的 HTTPS 链接，或切换支持本地素材的渠道"}
}

// BytePlus accepts inline images and audio, but reference videos need an online
// URL or asset ID. A local resource would otherwise be hydrated to base64.
func isBytePlusVideoInput(input Input) bool {
	if !model.IsVolcengineArkVideoProtocol(model.ChannelInterfaceType(input.Config.InterfaceType)) {
		return false
	}
	endpoint, err := url.Parse(strings.TrimSpace(input.Config.BaseURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(endpoint.Hostname()))
	return host == "ark.ap-southeast.bytepluses.com" ||
		(strings.HasPrefix(host, "ark.") && (strings.HasSuffix(host, ".bytepluses.com") || strings.HasSuffix(host, ".byteplusapi.com")))
}

func validateBytePlusVideoTransport(ctx context.Context, input Input) error {
	if !isBytePlusVideoInput(input) {
		return nil
	}
	if input.Config.ChannelID == "" && input.Config.ReferenceMediaTransport["video"] == "inline" && len(input.ReferenceVideos) > 0 {
		return &kernel.AppError{Status: 400, Code: 400, Reason: "invalid_reference_transport", Message: "BytePlus 参考视频不支持直接传素材，请将视频传输方式改为自动、对象存储或在线链接"}
	}
	runtime, _ := RuntimeFromContext(ctx)
	var blocked []string
	var required []map[string]any
	for index, media := range input.ReferenceVideos {
		if strings.HasPrefix(media.StorageKey, "resource:") && !mediaPolicyForKind(ctx, input, "video", MediaHydrationPolicyFor(ctx, input)).ManualURL {
			if runtime.Resources != nil && !runtime.Resources.LocalMode() {
				continue
			}
			if runtime.ReferenceStorage != nil {
				enabled, err := runtime.ReferenceStorage.Enabled()
				if err != nil {
					return kernel.WrapAppError(500, "参考素材对象存储配置无法读取，请检查存储设置", err)
				}
				if enabled {
					continue
				}
			}
		}
		address, err := url.Parse(strings.TrimSpace(media.URL))
		remote := err == nil && address.Scheme == "https" && address.Hostname() != "" && address.User == nil
		asset := err == nil && address.Scheme == "asset" && address.Hostname() != "" && address.User == nil && address.Path == "" && address.RawQuery == "" && address.Fragment == ""
		if !strings.HasPrefix(media.StorageKey, "resource:") && (remote || asset) {
			continue
		}
		blocked = append(blocked, fmt.Sprintf("参考视频 %d", index+1))
		required = append(required, map[string]any{"kind": "video", "index": index})
	}
	if len(blocked) == 0 {
		return nil
	}
	return &kernel.AppError{Status: 400, Code: 400, Reason: "reference_media_requires_url", Details: map[string]any{"requiredReferences": required}, Message: "BytePlus 无法直接读取本地参考视频：" + strings.Join(blocked, "、") + "。请改用可公开访问的 HTTPS 视频链接或 BytePlus 素材 ID（asset://），或切换支持本地视频的渠道。图片和音频可以继续使用本地文件"}
}
