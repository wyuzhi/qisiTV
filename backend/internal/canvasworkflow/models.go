package canvasworkflow

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/modelcatalog"
)

// Resolve a public model selection against current owned channel configuration;
// never accept endpoints or credentials supplied in a workflow definition.
func SelectModel(host CompileHost, n Node, recipe *Recipe) (bool, error) {
	option := stringValue(n.Config["modelOption"])
	if option == "" {
		return false, nil
	}
	snapshot, err := host.ProviderConfig()
	if err != nil {
		return false, err
	}
	raw, _ := json.Marshal(snapshot)
	for _, candidate := range modelcatalog.ParseLocalChannelModels(raw) {
		if !candidate.Enabled || generation.UpscaleMediaType(candidate.Model) != "" || candidate.Capability != n.MediaType || candidate.Protocol == "" || candidate.ChannelID+"::"+candidate.Model != option {
			continue
		}
		old, _ := recipe.Request.Input["config"].(map[string]any)
		recipe.ChannelID = candidate.ChannelID
		if beeftv.IsManagedChannel(candidate.ChannelID, "", candidate.BaseURL) {
			recipe.ChannelID = "@beeftv"
		}
		if stringValue(old["model"]) == candidate.Model && stringValue(old["interfaceType"]) == candidate.Protocol && strings.TrimRight(stringValue(old["baseUrl"]), "/") == strings.TrimRight(candidate.BaseURL, "/") {
			return false, nil
		}
		config := map[string]any{"model": candidate.Model, "interfaceType": candidate.Protocol, "baseUrl": candidate.BaseURL, "capabilityConfig": candidate.CapabilityConfig}
		if candidate.ImageCapabilitiesVersion != nil && strings.TrimSpace(*candidate.ImageCapabilitiesVersion) != "" {
			config["imageCapabilitiesVersion"] = strings.TrimSpace(*candidate.ImageCapabilitiesVersion)
		}
		if candidate.VideoCapabilitiesVersion != nil && strings.TrimSpace(*candidate.VideoCapabilitiesVersion) != "" {
			config["videoCapabilitiesVersion"] = strings.TrimSpace(*candidate.VideoCapabilitiesVersion)
		}
		if candidate.MediaCapabilitiesVersion != nil && strings.TrimSpace(*candidate.MediaCapabilitiesVersion) != "" {
			config["mediaCapabilitiesVersion"] = strings.TrimSpace(*candidate.MediaCapabilitiesVersion)
		}
		if len(candidate.MediaCapabilities) > 0 {
			var mediaCaps any
			if json.Unmarshal(candidate.MediaCapabilities, &mediaCaps) == nil {
				config["mediaCapabilities"] = mediaCaps
			}
		}
		carryCompatibleModelConfig(config, old, candidate)
		recipe.Request.Input["config"] = config
		recipe.Request.Model = candidate.Model
		recipe.Request.Provider = ""
		recipe.Request.LogicalModelID = ""
		return true, nil
	}
	return false, BadRequest("请选择当前已启用、类型匹配的模型")
}

func decodeModelCapabilityConfig(raw any) *modelcatalog.ModelCapabilityConfig {
	if raw == nil {
		return nil
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	decoded, decErr := modelcatalog.DecodeModelCapabilityConfig(string(encoded))
	if decErr != nil {
		return nil
	}
	return decoded
}

func carryCompatibleModelConfig(dst, old map[string]any, candidate modelcatalog.LocalChannelModel) {
	profile := decodeModelCapabilityConfig(candidate.CapabilityConfig)
	if len(old) == 0 {
		if candidate.Capability == "image" && profile != nil && profile.Image != nil && profile.Image.FixedOutputs > 0 {
			dst["count"] = strconv.Itoa(profile.Image.FixedOutputs)
		}
		return
	}
	if profile == nil || (candidate.Capability == "video" && profile.Video == nil) || (candidate.Capability == "image" && profile.Image == nil) {
		for _, key := range []string{"size", "quality", "vquality", "videoSeconds", "seed", "videoGenerateAudio", "videoWatermark", "generateAudio", "watermark", "count"} {
			if v, ok := old[key]; ok {
				dst[key] = v
			}
		}
		return
	}
	if v, ok := old["seed"]; ok {
		dst["seed"] = v
	}
	switch candidate.Capability {
	case "video":
		carryCompatibleVideoConfig(dst, old, profile.Video)
	case "image":
		carryCompatibleImageConfig(dst, old, profile.Image)
	default:
		for _, key := range []string{"size", "quality", "count"} {
			if v, ok := old[key]; ok {
				dst[key] = v
			}
		}
	}
}

func carryCompatibleVideoConfig(dst, old map[string]any, video *modelcatalog.VideoCapabilityConfig) {
	if rawSize, ok := old["size"]; ok && len(video.Ratios) > 0 {
		size := stringValue(rawSize)
		if modelcatalog.VideoRatioAllowed(video.Ratios, size) {
			dst["size"] = rawSize
		} else if video.DefaultRatio != "" {
			dst["size"] = video.DefaultRatio
		} else {
			dst["size"] = video.Ratios[0]
		}
	}
	if rawQuality, ok := old["vquality"]; ok && len(video.Resolutions) > 0 {
		if matched := modelcatalog.VideoResolutionNameRequest(video, stringValue(rawQuality)); matched != "" {
			dst["vquality"] = matched
		} else if video.DefaultResolution != "" {
			dst["vquality"] = video.DefaultResolution
		} else {
			dst["vquality"] = video.Resolutions[0]
		}
	}
	if rawSeconds, ok := old["videoSeconds"]; ok && modelcatalog.VideoDurationSupported(video) {
		if videoSecondsCompatible(video.Duration, rawSeconds) {
			dst["videoSeconds"] = rawSeconds
		} else if fallback := defaultVideoDurationValue(video.Duration); fallback != "" {
			dst["videoSeconds"] = fallback
		}
	}
	if video.GenerateAudio.Supported {
		if v, ok := old["videoGenerateAudio"]; ok {
			dst["videoGenerateAudio"] = v
		} else if v, ok := old["generateAudio"]; ok {
			dst["videoGenerateAudio"] = v
		}
	}
	if video.Watermark.Supported {
		if v, ok := old["videoWatermark"]; ok {
			dst["videoWatermark"] = v
		} else if v, ok := old["watermark"]; ok {
			dst["videoWatermark"] = v
		}
	}
}

func carryCompatibleImageConfig(dst, old map[string]any, img *modelcatalog.ImageCapabilityConfig) {
	if rawSize, ok := old["size"]; ok && img.Size.Parameter != "none" {
		size := stringValue(rawSize)
		if img.Size.AllowCustom || len(img.Size.Values) == 0 || containsFold(img.Size.Values, size) {
			dst["size"] = rawSize
		} else if img.Size.Default != "" {
			dst["size"] = img.Size.Default
		} else if len(img.Size.Values) > 0 {
			dst["size"] = img.Size.Values[0]
		}
	}
	if rawQuality, ok := old["quality"]; ok && img.Quality.Supported {
		q := stringValue(rawQuality)
		if len(img.Quality.Values) == 0 || containsFold(img.Quality.Values, q) {
			dst["quality"] = rawQuality
		} else if img.Quality.Default != "" {
			dst["quality"] = img.Quality.Default
		}
	}
	if img.FixedOutputs > 0 {
		dst["count"] = strconv.Itoa(img.FixedOutputs)
	} else if rawCount, ok := old["count"]; ok {
		count, err := strconv.Atoi(stringValue(rawCount))
		if err == nil && count > 0 && (img.MaxOutputs <= 0 || count <= img.MaxOutputs) {
			dst["count"] = rawCount
		} else if img.MaxOutputs > 0 {
			dst["count"] = "1"
		}
	}
}

func videoSecondsCompatible(duration modelcatalog.VideoDurationConfig, raw any) bool {
	seconds, err := strconv.ParseFloat(stringValue(raw), 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return false
	}
	if duration.Continuous {
		minVal := float64(duration.Min)
		if duration.FractionalMin > 0 {
			minVal = duration.FractionalMin
		}
		return seconds >= minVal && (duration.Max <= 0 || seconds <= float64(duration.Max))
	}
	if seconds != math.Trunc(seconds) {
		return false
	}
	return modelcatalog.VideoDurationAllowed(duration, int(seconds))
}

func defaultVideoDurationValue(duration modelcatalog.VideoDurationConfig) string {
	if duration.Default > 0 {
		return strconv.Itoa(duration.Default)
	}
	for _, v := range duration.Values {
		if v > 0 {
			return strconv.Itoa(v)
		}
	}
	if duration.Min > 0 {
		return strconv.Itoa(duration.Min)
	}
	return ""
}

func containsFold(items []string, target string) bool {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return false
	}
	for _, item := range items {
		if strings.EqualFold(strings.TrimSpace(item), trimmed) {
			return true
		}
	}
	return false
}
