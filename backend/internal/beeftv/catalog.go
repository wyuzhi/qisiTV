package beeftv

import (
	"encoding/json"
	"slices"
	"strings"
	"unicode"

	"infinite-canvas/backend/internal/channelurl"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/pricing"
	"infinite-canvas/backend/internal/providerpreset"
	"infinite-canvas/backend/internal/workspace"
)

// DefaultManagedAssistantModel 是 BeefTV 连接授权后写入的助手模型：按 10-26
// 会议结论改用成本最低的 DeepSeek Flash，跑通助手的基础流程。它只用于初始化，
// 已经保存过助手模型的用户不会被改写（见 UpdateCatalog）。
const DefaultManagedAssistantModel = "deepseek-v4.1-flash"

// DefaultManagedMediaReviewModel 是 BeefTV 官方算力默认的独立多模态审片模型：
// 当目录包含该全模态模型时，为新连接及尚未设置过默认多模态模型的已连接工作区一次性启用，
// 之后尊重用户的手动切换或关闭（见 UpdateCatalog）。
const DefaultManagedMediaReviewModel = "qwen3.8-omni-flash"

func applyCatalogSnapshot(store *workspace.ProviderConfig, baseURL string, models []CatalogModel, previousAccountID, nextAccountID, authorizationID string) (int64, bool, error) {
	if store == nil {
		return 0, false, nil
	}
	canonicalBase, hasCanonicalBase := channelurl.CanonicalBeefTVOrigin(baseURL)
	return store.UpdateCatalog(authorizationID, func(config map[string]any) (workspace.CatalogDefaults, error) {
		// Reconnecting replaces the official channel saved under the pre-rename ID.
		channels := withoutLegacyOfficialChannel(config["channels"])
		replaced := false
		replaceModels := previousAccountID != "" && nextAccountID != "" && previousAccountID != nextAccountID
		previousVideos := map[string]bool{}
		if !replaceModels {
			for _, raw := range channels {
				channel, _ := raw.(map[string]any)
				if channel["id"] != ChannelID {
					continue
				}
				profiles, _ := channel["modelProfiles"].([]any)
				for _, raw := range profiles {
					profile, _ := raw.(map[string]any)
					version, _ := profile["videoCapabilitiesVersion"].(string)
					cfg, _ := profile["capabilityConfig"].(map[string]any)
					video, _ := json.Marshal(cfg["video"])
					if _, valid := NormalizeVersionedVideoCapability(video, version); valid {
						id, _ := profile["model"].(string)
						previousVideos[id] = true
					}
				}
			}
		}
		nextModels := make([]any, 0, len(models))
		nextProfiles := make([]any, 0, len(models))
		for _, model := range models {
			nextModels = append(nextModels, model.ID)
			profile := map[string]any{"model": model.ID}
			// A refreshed catalog owns this quote. Clear a stale quote when the
			// current account/model no longer supplies one.
			profile["videoPricing"] = nil
			if quote, ok := NormalizeCatalogVideoPricing(model.VideoPricing); ok {
				profile["videoPricing"] = quote
			}
			if table, ok := pricing.Normalize(model.Pricing); ok {
				profile["pricing"] = table
			} else {
				profile["pricing"] = nil
			}
			if model.DisplayName != "" {
				profile["displayName"] = model.DisplayName
			}
			capability, protocol := catalogCapabilityAndProtocol(model)
			if previousVideos[model.ID] && (model.ModelType == "" || model.ModelType == "video") {
				// A partial refresh cannot reclassify an established video as chat
				// merely because this response omitted its media declaration.
				capability, protocol = "video", "openai-videos"
			}
			if catalogClearsGeneration(model) {
				profile["capability"] = ""
				profile["protocol"] = ""
			} else {
				if capability != "" {
					profile["capability"] = capability
				}
				if protocol != "" {
					profile["protocol"] = protocol
				}
				if modalities := catalogInputModalities(model, capability, protocol); len(modalities) > 0 {
					profile["inputModalities"] = modalities
				}
				if capability == "video" {
					if video, ok := NormalizeVersionedVideoCapability(model.VideoCapabilities, model.VideoCapabilitiesVersion); ok {
						profile["capabilityConfig"] = map[string]any{"version": 1, "video": video}
						profile["videoCapabilitiesVersion"] = strings.TrimSpace(model.VideoCapabilitiesVersion)
					}
				}
				if capability == "image" {
					// A partial/older directory must not replace the last valid server
					// declaration with local model defaults. A valid new version replaces it.
					if image, ok := NormalizeCatalogImageCapability(model.ImageCapabilities); ok && model.ImageCapabilitiesVersion != "" {
						profile["capabilityConfig"] = map[string]any{"version": 1, "image": image}
						profile["imageCapabilitiesVersion"] = model.ImageCapabilitiesVersion
					}
				}
			}
			if len(model.MediaCapabilities) > 0 && model.MediaCapabilitiesVersion != "" {
				profile["mediaCapabilities"], profile["mediaCapabilitiesVersion"] = model.MediaCapabilities, model.MediaCapabilitiesVersion
			}
			nextProfiles = append(nextProfiles, profile)
		}
		for index, raw := range channels {
			channel, ok := raw.(map[string]any)
			if !ok || channel["id"] != ChannelID {
				continue
			}
			if replaceModels {
				channel["models"] = nextModels
				channel["modelProfiles"] = nextProfiles
			} else {
				// Availability belongs to the current account's catalog. Preserve
				// overrides only for models that are still present in that catalog.
				channel["models"] = nextModels
				available := make(map[string]bool, len(models))
				for _, model := range models {
					available[model.ID] = true
				}
				profiles := make([]any, 0, len(models))
				for _, raw := range mergeProfiles(channel["modelProfiles"], nextProfiles) {
					profile, _ := raw.(map[string]any)
					id, _ := profile["model"].(string)
					if available[id] {
						profiles = append(profiles, raw)
					}
				}
				channel["modelProfiles"] = profiles
			}
			channel["apiKey"] = ""
			channel["credentialRef"] = CredentialRef
			if hasCanonicalBase {
				channel["baseUrl"] = canonicalBase
			}
			channels[index] = channel
			replaced = true
			break
		}
		if !replaced {
			entry := map[string]any{
				"id": ChannelID, "models": nextModels, "modelProfiles": nextProfiles,
				"apiKey": "", "credentialRef": CredentialRef, "enabled": true,
			}
			if hasCanonicalBase {
				entry["baseUrl"] = canonicalBase
			}
			channels = append([]any{entry}, channels...)
		}
		config["channels"] = channels
		var defaults workspace.CatalogDefaults
		channelAliases := map[string]any(nil)
		for _, raw := range channels {
			channel, _ := raw.(map[string]any)
			if channel["id"] != ChannelID {
				continue
			}
			if aliases, ok := channel["modelAliases"].(map[string]any); ok {
				channelAliases = aliases
			}
			break
		}
		resolveAlias := func(canonical string) string {
			if alias, ok := channelAliases[canonical].(string); ok && strings.TrimSpace(alias) != "" {
				return strings.TrimSpace(alias)
			}
			return canonical
		}
		if authorizationID != "" {
			preferred := resolveAlias(DefaultManagedAssistantModel)
			// Only the freshly fetched catalog can establish availability, not a stale merged entry.
			for _, model := range models {
				capability, protocol := catalogCapabilityAndProtocol(model)
				if model.ID == preferred && capability == "text" && (protocol == "chat-completion" || protocol == "claude-api" || protocol == "responses" || protocol == "openai-response") {
					defaults.AssistantModel = ChannelID + "::" + preferred
					break
				}
			}
		}
		preferredReview := resolveAlias(DefaultManagedMediaReviewModel)
		for _, model := range models {
			if model.ID != preferredReview {
				continue
			}
			capability, protocol := catalogCapabilityAndProtocol(model)
			modalities := catalogInputModalities(model, capability, protocol)
			if capability == "text" && protocol == "chat-completion" &&
				slices.Contains(modalities, "image") &&
				slices.Contains(modalities, "video") &&
				slices.Contains(modalities, "audio") {
				defaults.MediaReviewModel = ChannelID + "::" + preferredReview
			}
			break
		}
		return defaults, nil
	})
}

func clearBeefTVModels(store *workspace.ProviderConfig, baseURL string) (int64, bool, error) {
	if store == nil {
		return 0, false, nil
	}
	canonicalBase, hasCanonicalBase := channelurl.CanonicalBeefTVOrigin(baseURL)
	return store.UpdateCatalog("", func(config map[string]any) (workspace.CatalogDefaults, error) {
		channels, _ := config["channels"].([]any)
		for index, raw := range channels {
			channel, ok := raw.(map[string]any)
			if !ok || channel["id"] != ChannelID {
				continue
			}
			channel["models"] = []any{}
			channel["modelProfiles"] = []any{}
			channel["apiKey"] = ""
			if hasCanonicalBase {
				channel["baseUrl"] = canonicalBase
			}
			delete(channel, "credentialRef")
			channels[index] = channel
		}
		config["channels"] = channels
		return workspace.CatalogDefaults{}, nil
	})
}

func syncBeefTVBaseURL(store *workspace.ProviderConfig, baseURL string) (int64, bool, error) {
	if store == nil {
		return 0, false, nil
	}
	canonicalBase, ok := channelurl.CanonicalBeefTVOrigin(baseURL)
	if !ok {
		return 0, false, nil
	}
	return store.UpdateCatalog("", func(config map[string]any) (workspace.CatalogDefaults, error) {
		channels, _ := config["channels"].([]any)
		for index, raw := range channels {
			channel, ok := raw.(map[string]any)
			if !ok || channel["id"] != ChannelID {
				continue
			}
			if current, _ := channel["baseUrl"].(string); current != canonicalBase {
				channel["baseUrl"] = canonicalBase
				channels[index] = channel
			}
			break
		}
		config["channels"] = channels
		return workspace.CatalogDefaults{}, nil
	})
}

func catalogCapabilityAndProtocol(model CatalogModel) (capability, protocol string) {
	if audio, ok := model.MediaCapabilities["audio"]; ok && model.MediaCapabilitiesVersion != "" && len(audio.Operations) > 0 {
		return "audio", "openai-audio"
	}
	if _, ok := NormalizeVersionedVideoCapability(model.VideoCapabilities, model.VideoCapabilitiesVersion); ok {
		return "video", "openai-videos"
	}
	if contract, ok := providerpreset.BeefTVImageContract(model.ID); ok {
		return "image", contract.Protocol
	}
	if contract, ok := providerpreset.BeefTVVideoContract(model.ID); ok {
		return "video", contract.Protocol
	}
	id := strings.ToLower(strings.TrimSpace(model.ID))
	modelType := strings.ToLower(strings.TrimSpace(model.ModelType))
	endpoints := catalogEndpoints(model)
	if catalogClearsGeneration(model) {
		return "", ""
	}
	switch modelType {
	case "text", "image", "video", "audio":
		capability = modelType
	}
	type mapping struct {
		capability string
		protocol   string
		endpoints  []string
	}
	for _, item := range []mapping{
		{capability: "image", protocol: "openai-image", endpoints: []string{"image-generation", "images", "images.generations"}},
		{capability: "video", protocol: "openai-videos", endpoints: []string{"openai-video", "videos", "videos.generations"}},
		{capability: "audio", protocol: "openai-audio", endpoints: []string{"audio.speech", "audio-speech"}},
		{capability: "text", protocol: "openai-response", endpoints: []string{"openai-response", "openai-response-compact", "responses"}},
		{capability: "text", protocol: "claude-api", endpoints: []string{"anthropic", "messages"}},
		{capability: "text", protocol: "gemini-generate-content", endpoints: []string{"gemini"}},
	} {
		if !containsAnyString(endpoints, item.endpoints) {
			continue
		}
		if capability == "" {
			capability = item.capability
		}
		if protocol == "" && (capability == item.capability || capability == "") {
			protocol = item.protocol
		}
	}
	// BeefTV-only name fallback: /v1/models often tags MiniMax speech/music as
	// generic openai. Use it only when the catalog did not already set a type.
	if capability == "" && protocol == "" && catalogIsSpeechOrMusic(id) {
		return "audio", "openai-audio"
	}
	if capability == "audio" && protocol == "" && (catalogIsSpeechOrMusic(id) || modelType == "audio") {
		protocol = "openai-audio"
	}
	if containsAnyString(endpoints, []string{"openai", "chat.completions"}) {
		if capability == "" {
			capability = "text"
		}
		if protocol == "" && capability == "text" {
			protocol = "chat-completion"
		}
	}
	if protocol == "" {
		switch capability {
		case "image":
			protocol = "openai-image"
		case "video":
			protocol = "openai-videos"
		case "audio":
			protocol = "openai-audio"
		case "text":
			protocol = "chat-completion"
		}
	}
	return capability, protocol
}

func catalogEndpoints(model CatalogModel) []string {
	endpoints := make([]string, 0, len(model.SupportedEndpointTypes))
	for _, endpoint := range model.SupportedEndpointTypes {
		if item := strings.ToLower(strings.TrimSpace(endpoint)); item != "" {
			endpoints = append(endpoints, item)
		}
	}
	return endpoints
}

func catalogInputModalities(model CatalogModel, capability, protocol string) []string {
	if modalities := modelcatalog.NormalizeCatalogInputModalities(model.InputModalities); len(modalities) > 0 {
		return modalities
	}
	if capability == "text" && (protocol == "" || protocol == "chat-completion") {
		if defaults := modelcatalog.OfficialDefaultReviewInputModalities(model.ID); len(defaults) > 0 {
			return defaults
		}
	}
	return nil
}

func catalogClearsGeneration(model CatalogModel) bool {
	if model.MediaCapabilitiesVersion != "" && len(model.MediaCapabilities) > 0 {
		audioCap, hasAudio := model.MediaCapabilities["audio"]
		videoCap, hasVideo := model.MediaCapabilities["video"]
		_, hasUpscale := model.MediaCapabilities["upscale"]
		hasAudioOps := hasAudio && len(audioCap.Operations) > 0
		hasVideoOps := hasVideo && len(videoCap.Operations) > 0
		if hasAudioOps || hasVideoOps || hasUpscale {
			allDedicatedTools := true
			if hasAudioOps {
				for _, op := range audioCap.Operations {
					switch strings.TrimSpace(op) {
					case "stem_separation", "video_dubbing":
					default:
						allDedicatedTools = false
					}
				}
			}
			if hasVideoOps && allDedicatedTools {
				for _, op := range videoCap.Operations {
					switch strings.TrimSpace(op) {
					case "subtitle_erase", "watermark_erase", "privacy_protect", "video_translation", "depth_capture":
					default:
						allDedicatedTools = false
					}
				}
			}
			if allDedicatedTools {
				return true
			}
		}
	}
	id := strings.ToLower(strings.TrimSpace(model.ID))
	modelType := strings.ToLower(strings.TrimSpace(model.ModelType))
	endpoints := catalogEndpoints(model)
	if containsAnyString(endpoints, []string{"audio.transcriptions", "audio-transcriptions", "transcriptions"}) {
		return true
	}
	if modelType != "" && modelType != "audio" {
		return false
	}
	return catalogIsTranscriptionName(id)
}

func catalogIsTranscriptionName(id string) bool {
	return catalogHasNameToken(id, "asr", "stt", "whisper", "transcription", "transcriptions", "transcribe")
}

func catalogIsSpeechOrMusic(id string) bool {
	if catalogIsTranscriptionName(id) {
		return false
	}
	return catalogHasNameToken(id, "speech", "tts", "music")
}

func catalogHasNameToken(id string, tokens ...string) bool {
	want := make(map[string]bool, len(tokens))
	for _, token := range tokens {
		want[token] = true
	}
	for _, part := range strings.FieldsFunc(strings.ToLower(strings.TrimSpace(id)), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsNumber(r)
	}) {
		if want[part] {
			return true
		}
	}
	return false
}

func containsAnyString(values, candidates []string) bool {
	seen := map[string]bool{}
	for _, value := range values {
		seen[value] = true
	}
	for _, candidate := range candidates {
		if seen[candidate] {
			return true
		}
	}
	return false
}

func mergeProfiles(existing any, incoming []any) []any {
	byModel := map[string]map[string]any{}
	order := make([]string, 0)
	add := func(value any) {
		profile, ok := value.(map[string]any)
		if !ok {
			return
		}
		model, _ := profile["model"].(string)
		if strings.TrimSpace(model) == "" {
			return
		}
		if _, ok := byModel[model]; !ok {
			order = append(order, model)
		}
		merged := map[string]any{}
		for key, child := range byModel[model] {
			merged[key] = child
		}
		for key, child := range profile {
			merged[key] = child
		}
		byModel[model] = merged
	}
	if items, ok := existing.([]any); ok {
		for _, item := range items {
			add(item)
		}
	}
	for _, item := range incoming {
		add(item)
	}
	result := make([]any, 0, len(order))
	for _, model := range order {
		result = append(result, byModel[model])
	}
	return result
}

func cloneAnyMap(value map[string]any) (map[string]any, error) {
	if value == nil {
		return map[string]any{}, nil
	}
	body, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	var clone map[string]any
	if err := json.Unmarshal(body, &clone); err != nil {
		return nil, err
	}
	return clone, nil
}

func RedactConfig(config map[string]any, managed bool) map[string]any {
	if config == nil {
		return config
	}
	redacted, err := cloneAnyMap(config)
	if err != nil {
		return config
	}
	channels, _ := redacted["channels"].([]any)
	for index, raw := range channels {
		channel, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := channel["id"].(string)
		if id != ChannelID {
			continue
		}
		apiKey, _ := channel["apiKey"].(string)
		secretKey, _ := channel["secretKey"].(string)
		hasKey := strings.TrimSpace(apiKey) != "" || strings.TrimSpace(secretKey) != "" || managed
		channel["apiKey"] = ""
		channel["secretKey"] = ""
		if managed {
			channel["credentialRef"] = CredentialRef
			channel["hasApiKey"] = true
		} else if hasKey {
			channel["hasApiKey"] = true
		}
		delete(channel, "encryptedApiKey")
		delete(channel, "deviceCode")
		delete(channel, "device_code")
		channels[index] = channel
	}
	redacted["channels"] = channels
	return redacted
}

func PreserveManagedChannel(incoming, existing map[string]any, managed bool) {
	if incoming == nil {
		return
	}
	incomingChannels, _ := incoming["channels"].([]any)
	existingChannels, _ := existing["channels"].([]any)
	existingBeef := findChannel(existingChannels, ChannelID)
	// After reconnecting, the saved config holds only the current official
	// channel. A page that loaded before that still sends the old one; drop it
	// so it does not come back. Before reconnecting it stays as the user left it.
	if managed {
		incomingChannels = withoutLegacyOfficialChannel(incomingChannels)
	}
	found := false
	for index, raw := range incomingChannels {
		channel, ok := raw.(map[string]any)
		if !ok || channel["id"] != ChannelID {
			continue
		}
		found = true
		delete(channel, "deviceCode")
		delete(channel, "device_code")
		delete(channel, "encryptedApiKey")
		if existingBeef != nil {
			channel["models"] = existingBeef["models"]
			channel["modelProfiles"] = existingBeef["modelProfiles"]
			if baseURL, _ := existingBeef["baseUrl"].(string); strings.TrimSpace(baseURL) != "" {
				channel["baseUrl"] = existingBeef["baseUrl"]
			}
		}
		if managed {
			channel["apiKey"] = ""
			channel["secretKey"] = ""
			channel["credentialRef"] = CredentialRef
		} else if existingBeef != nil {
			incomingKey, _ := channel["apiKey"].(string)
			if incomingKey == "" || incomingKey == workspace.RedactedSecret {
				if previous, ok := existingBeef["apiKey"]; ok {
					channel["apiKey"] = previous
				}
			}
			incomingSecret, _ := channel["secretKey"].(string)
			if incomingSecret == "" || incomingSecret == workspace.RedactedSecret {
				if previous, ok := existingBeef["secretKey"]; ok {
					channel["secretKey"] = previous
				}
			}
		}
		incomingChannels[index] = channel
	}
	if !found && existingBeef != nil {
		cloned, err := cloneAnyMap(existingBeef)
		if err == nil {
			delete(cloned, "deviceCode")
			delete(cloned, "device_code")
			delete(cloned, "encryptedApiKey")
			if managed {
				cloned["apiKey"] = ""
				cloned["secretKey"] = ""
				cloned["credentialRef"] = CredentialRef
			}
			incomingChannels = append([]any{cloned}, incomingChannels...)
		}
	}
	incoming["channels"] = incomingChannels
}

// withoutLegacyOfficialChannel removes saved channels that still use an ID the
// official preset lists as legacy (releases before v2.2.0 saved it as
// "beefapi"). Channel IDs are generated, never typed, so such an entry can only
// be the old official channel, which this release no longer recognizes.
func withoutLegacyOfficialChannel(raw any) []any {
	legacy := map[string]bool{}
	for _, preset := range providerpreset.BuiltinChannels() {
		if preset.ID == ChannelID {
			for _, id := range preset.LegacyIDs {
				legacy[id] = true
			}
		}
	}
	channels, _ := raw.([]any)
	kept := make([]any, 0, len(channels))
	for _, item := range channels {
		if channel, ok := item.(map[string]any); ok {
			if id, _ := channel["id"].(string); legacy[id] {
				continue
			}
		}
		kept = append(kept, item)
	}
	return kept
}

func findChannel(channels []any, id string) map[string]any {
	for _, raw := range channels {
		channel, ok := raw.(map[string]any)
		if ok && channel["id"] == id {
			return channel
		}
	}
	return nil
}
