package modelcatalog

import (
	"encoding/json"
	"strings"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/pricing"
	"qisitv/backend/internal/protocol"
	"qisitv/backend/internal/providerpreset"
)

type LocalChannelModel struct {
	ChannelID                string
	ChannelScope             string
	BaseURL                  string
	Enabled                  bool
	Model                    string
	DisplayName              string
	Capability               string
	Protocol                 string
	CapabilitySource         string
	CapabilityConfig         any
	ImageCapabilitiesVersion *string
	VideoCapabilitiesVersion *string
	MediaCapabilitiesVersion *string
	MediaCapabilities        json.RawMessage
	VideoPricing             json.RawMessage
	Pricing                  json.RawMessage
}

func (item LocalChannelModel) HasVersionedCapability(capability string) bool {
	capKind := strings.TrimSpace(capability)
	if capKind == "audio" || (capKind != "" && DedicatedCanvasMediaCapability(item.MediaCapabilities) == capKind) {
		return item.MediaCapabilitiesVersion != nil && strings.TrimSpace(*item.MediaCapabilitiesVersion) != ""
	}
	section, ok := item.CapabilityConfig.(map[string]any)
	if !ok {
		return false
	}
	switch capKind {
	case "image":
		return section["image"] != nil && item.ImageCapabilitiesVersion != nil && strings.TrimSpace(*item.ImageCapabilitiesVersion) != ""
	case "video":
		return section["video"] != nil && item.VideoCapabilitiesVersion != nil && strings.TrimSpace(*item.VideoCapabilitiesVersion) != ""
	default:
		return false
	}
}

// DedicatedCanvasMediaCapability returns the canvas node capability ("audio" or "video")
// for dedicated managed-media-v1 tools configured directly on audio/video nodes
// (video_dubbing, stem_separation, video_translation) even when local-model-config leaves
// top-level capability blank to keep them out of generic UI pickers.
// Tools with dedicated canvas ops (upscale, subtitle_erase, watermark_erase, privacy_protect, depth_capture) return "".
func DedicatedCanvasMediaCapability(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	var caps struct {
		Audio *struct {
			Operations []string `json:"operations"`
		} `json:"audio"`
		Video *struct {
			Operations []string `json:"operations"`
		} `json:"video"`
	}
	if json.Unmarshal(raw, &caps) != nil {
		return ""
	}
	if caps.Audio != nil {
		for _, op := range caps.Audio.Operations {
			switch strings.ToLower(strings.TrimSpace(op)) {
			case "video_dubbing", "stem_separation":
				return "audio"
			}
		}
	}
	if caps.Video != nil {
		for _, op := range caps.Video.Operations {
			if strings.EqualFold(strings.TrimSpace(op), "video_translation") {
				return "video"
			}
		}
	}
	return ""
}

func dedicatedMediaCapabilitySummary(raw []byte, capKind string) map[string]any {
	if len(raw) == 0 || strings.TrimSpace(capKind) == "" {
		return nil
	}
	var parsed map[string]any
	if json.Unmarshal(raw, &parsed) != nil {
		return nil
	}
	section, ok := parsed[capKind].(map[string]any)
	if !ok || len(section) == 0 {
		return nil
	}
	return map[string]any{capKind: section}
}

func (item LocalChannelModel) HasDeclaredCapability() bool {
	if item.HasVersionedCapability(item.Capability) {
		return true
	}
	section, ok := item.CapabilityConfig.(map[string]any)
	if !ok || section[item.Capability] == nil {
		return false
	}
	return strings.TrimSpace(item.ChannelScope) == "system" ||
		strings.TrimSpace(item.CapabilitySource) == "user"
}

func ParseLocalChannelModels(body []byte) []LocalChannelModel {
	if len(body) == 0 {
		return nil
	}
	var snapshot struct {
		Channels []struct {
			ID            string   `json:"id"`
			Scope         string   `json:"scope"`
			BaseURL       string   `json:"baseUrl"`
			InterfaceType string   `json:"interfaceType"`
			Enabled       *bool    `json:"enabled"`
			Models        []string `json:"models"`
			ModelProfiles []struct {
				Model                    string          `json:"model"`
				DisplayName              string          `json:"displayName"`
				Capability               string          `json:"capability"`
				Protocol                 string          `json:"protocol"`
				CapabilitySource         string          `json:"capabilitySource"`
				CapabilityConfig         json.RawMessage `json:"capabilityConfig"`
				ImageCapabilitiesVersion *string         `json:"imageCapabilitiesVersion"`
				VideoCapabilitiesVersion *string         `json:"videoCapabilitiesVersion"`
				MediaCapabilitiesVersion *string         `json:"mediaCapabilitiesVersion"`
				MediaCapabilities        json.RawMessage `json:"mediaCapabilities"`
				VideoPricing             json.RawMessage `json:"videoPricing"`
				Pricing                  json.RawMessage `json:"pricing"`
			} `json:"modelProfiles"`
		} `json:"channels"`
	}
	if json.Unmarshal(body, &snapshot) != nil {
		return nil
	}
	var result []LocalChannelModel
	for _, channel := range snapshot.Channels {
		if strings.TrimSpace(channel.ID) == "" {
			continue
		}
		enabled := channel.Enabled == nil || *channel.Enabled
		scope := strings.TrimSpace(channel.Scope)
		channelProtocol := strings.TrimSpace(channel.InterfaceType)
		profiles := map[string]LocalChannelModel{}
		for _, profile := range channel.ModelProfiles {
			proto := strings.TrimSpace(profile.Protocol)
			if proto == "" && DedicatedCanvasMediaCapability(profile.MediaCapabilities) == "" {
				proto = channelProtocol
			}
			item := LocalChannelModel{
				ChannelID: channel.ID, ChannelScope: scope, BaseURL: channel.BaseURL, Enabled: enabled,
				Model: profile.Model, DisplayName: strings.TrimSpace(profile.DisplayName),
				Capability: profile.Capability, Protocol: proto,
				CapabilitySource:         strings.TrimSpace(profile.CapabilitySource),
				VideoPricing:             profile.VideoPricing,
				Pricing:                  profile.Pricing,
				VideoCapabilitiesVersion: profile.VideoCapabilitiesVersion,
				ImageCapabilitiesVersion: profile.ImageCapabilitiesVersion,
				MediaCapabilitiesVersion: profile.MediaCapabilitiesVersion,
				MediaCapabilities:        profile.MediaCapabilities,
			}
			if len(profile.CapabilityConfig) > 0 {
				var value any
				if json.Unmarshal(profile.CapabilityConfig, &value) == nil {
					item.CapabilityConfig = value
				}
			}
			profiles[profile.Model] = item
		}
		for _, name := range channel.Models {
			item := profiles[name]
			item.ChannelID = channel.ID
			item.ChannelScope = scope
			item.BaseURL = channel.BaseURL
			item.Enabled = enabled
			item.Model = name
			if strings.TrimSpace(item.Protocol) == "" && channelProtocol != "" && DedicatedCanvasMediaCapability(item.MediaCapabilities) == "" {
				item.Protocol = channelProtocol
			}
			if item.DisplayName == "" {
				item.DisplayName = name
			}
			result = append(result, item)
		}
	}
	return result
}

// PublicPrices returns the validated quotes a public catalog may show: the
// video quote, and the price row only on the managed channel that wrote it.
// Arbitrary profile fields are never forwarded.
func (item LocalChannelModel) PublicPrices() (map[string]any, *pricing.Table) {
	var quote map[string]any
	if item.Capability == "video" {
		quote, _ = NormalizeCatalogVideoPricing(item.VideoPricing)
	}
	var table *pricing.Table
	if item.ChannelID == managedChannelID {
		table, _ = pricing.Normalize(item.Pricing)
	}
	return quote, table
}

// PublicCatalogFromLocalSnapshot projects a desktop provider snapshot into the
// sanitized public catalog without leaking upstream URLs, headers or keys.
func PublicCatalogFromLocalSnapshot(body []byte, workflow ...WorkflowLookup) (*CatalogResponse, error) {
	var workflowLookup WorkflowLookup
	if len(workflow) > 0 {
		workflowLookup = workflow[0]
	}
	var snapshot struct {
		Channels []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"channels"`
	}
	if len(body) > 0 {
		if err := json.Unmarshal(body, &snapshot); err != nil {
			return nil, err
		}
	}
	names := map[string]string{}
	for _, channel := range snapshot.Channels {
		names[channel.ID] = strings.TrimSpace(channel.Name)
	}
	channels := []PublicChannelCatalog{}
	indexes := map[string]int{}
	for _, item := range ParseLocalChannelModels(body) {
		if !item.Enabled || strings.TrimSpace(item.Model) == "" {
			continue
		}
		var public PublicChannelModel
		var declared bool
		if strings.TrimSpace(item.Capability) == "" {
			dedicatedCap := DedicatedCanvasMediaCapability(item.MediaCapabilities)
			if dedicatedCap == "" {
				continue
			}
			item.Capability = dedicatedCap
			declared = item.HasVersionedCapability(dedicatedCap)
			public = PublicChannelModel{
				ID:               item.Model,
				ModelKey:         item.Model,
				DisplayName:      item.DisplayName,
				Capability:       dedicatedCap,
				Protocol:         model.ChannelInterfaceType(item.Protocol),
				CapabilityConfig: dedicatedMediaCapabilitySummary(item.MediaCapabilities, dedicatedCap),
				Available:        true,
			}
		} else {
			cm := model.ChannelModel{ID: item.Model, ModelKey: item.Model, DisplayName: item.DisplayName, Capability: item.Capability, Protocol: model.ChannelInterfaceType(item.Protocol), Enabled: true}
			if item.Capability == "video" {
				if _, protocol, ok := providerpreset.HostedBeefTVVideoProfile(item.BaseURL, item.Model); ok {
					cm.Protocol = model.ChannelInterfaceType(protocol)
				}
			}
			declared = item.HasDeclaredCapability()
			capabilityConfig := item.CapabilityConfig
			if item.Capability == "video" && strings.TrimSpace(item.CapabilitySource) != "user" && !item.HasVersionedCapability("video") && workflowLookup != nil {
				if wf, ok := workflowLookup(string(cm.Protocol), protocol.CapabilityVideo, item.Model); ok {
					if projected := DefaultModelCapabilityConfigForModel(string(cm.Protocol), item.Model); projected != nil && projected.Video != nil {
						applyProtocolWorkflowVideoCapability(projected.Video, wf)
						capabilityConfig = projected
					}
				}
			}
			if capabilityConfig == nil {
				capabilityConfig = DefaultModelCapabilityConfigForModel(string(cm.Protocol), item.Model)
			}
			if capabilityConfig != nil {
				config, err := json.Marshal(capabilityConfig)
				if err != nil {
					return nil, err
				}
				if item.Capability == "video" {
					parsed, err := DecodeModelCapabilityConfig(string(config))
					if err != nil {
						continue
					}
					mapped, err := ModelCapabilityConfigToMap(ApplyLocalVideoContract(item, parsed))
					if err != nil {
						return nil, err
					}
					config, err = json.Marshal(mapped)
					if err != nil {
						return nil, err
					}
				}
				cm.CapabilityConfigJSON = string(config)
			}
			var err error
			public, err = SanitizeChannelModel(&cm)
			if err != nil {
				continue
			}
		}
		managedBeefTV := isLocalBeefTVRoute(item)
		public.CapabilityDeclared = &declared
		public.ManagedBeefTV = &managedBeefTV
		public.MediaCapabilities = item.MediaCapabilities
		public.VideoPricing, public.Pricing = item.PublicPrices()
		index, exists := indexes[item.ChannelID]
		if !exists {
			index = len(channels)
			indexes[item.ChannelID] = index
			name := names[item.ChannelID]
			if name == "" {
				name = item.ChannelID
			}
			channels = append(channels, PublicChannelCatalog{ID: item.ChannelID, Name: name, DisplayName: name, Models: []PublicChannelModel{}})
		}
		channels[index].Models = append(channels[index].Models, public)
	}
	response := NewCatalogResponse(CatalogSourceSystem, nil, channels)
	return &response, nil
}

// LocalChannelConfig extracts a single channel's runtime connection fields from a local model config snapshot.
// Only the managed system channel carries channelId so custom BYOK channels remain admitted as custom channels.
func LocalChannelConfig(body []byte, channelID string) (map[string]any, bool, error) {
	var snapshot struct {
		Channels []struct {
			ID                   string                    `json:"id"`
			BaseURL              string                    `json:"baseUrl"`
			APIKey               string                    `json:"apiKey"`
			SecretKey            string                    `json:"secretKey"`
			CredentialRef        string                    `json:"credentialRef"`
			APIFormat            string                    `json:"apiFormat"`
			InterfaceType        string                    `json:"interfaceType"`
			ReferenceAssetOrigin string                    `json:"referenceAssetOrigin"`
			Headers              []outbound.OutboundHeader `json:"headers"`
		} `json:"channels"`
	}
	if err := json.Unmarshal(body, &snapshot); err != nil {
		return nil, false, err
	}
	for _, channel := range snapshot.Channels {
		if channel.ID != channelID {
			continue
		}
		config := map[string]any{
			"baseUrl":       channel.BaseURL,
			"apiKey":        channel.APIKey,
			"apiFormat":     channel.APIFormat,
			"interfaceType": channel.InterfaceType,
		}
		if channel.SecretKey != "" {
			config["secretKey"] = channel.SecretKey
		}
		if channel.CredentialRef != "" {
			config["credentialRef"] = channel.CredentialRef
		}
		if channel.ID == managedChannelID {
			config["channelId"] = channel.ID
		}
		if origin := strings.TrimSpace(channel.ReferenceAssetOrigin); origin != "" {
			config["referenceAssetOrigin"] = origin
		}
		if len(channel.Headers) > 0 {
			config["headers"] = channel.Headers
		}
		return config, true, nil
	}
	return nil, false, nil
}
