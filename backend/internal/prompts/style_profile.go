package prompts

import (
	"encoding/json"
	"errors"
	"strings"
)

type StyleProfileDocument struct {
	SchemaVersion   int                 `json:"schemaVersion"`
	PresetID        string              `json:"presetId"`
	Title           string              `json:"title"`
	Description     string              `json:"description"`
	Tags            []string            `json:"tags"`
	Prompt          string              `json:"prompt"`
	NegativePrompt  string              `json:"negativePrompt"`
	CoverURL        string              `json:"coverUrl"`
	SourceProfileID string              `json:"sourceProfileId"`
	Selection       map[string]string   `json:"selection,omitempty"`
	Assets          []StyleProfileAsset `json:"assets"`
	ExecutionPolicy string              `json:"executionPolicy"`
	Source          string              `json:"source"`
	Revision        int                 `json:"revision"`
}

type StyleProfileAsset struct {
	ID                   string                       `json:"id"`
	Kind                 string                       `json:"kind"`
	Provider             string                       `json:"provider"`
	Title                string                       `json:"title"`
	Enabled              *bool                        `json:"enabled"`
	SourceID             string                       `json:"sourceId"`
	SourceURL            string                       `json:"sourceUrl"`
	Model                string                       `json:"model"`
	Version              string                       `json:"version"`
	BaseModels           []string                     `json:"baseModels"`
	TriggerWords         []string                     `json:"triggerWords"`
	PromptFragment       string                       `json:"promptFragment"`
	Weight               *float64                     `json:"weight"`
	Parameters           *StyleProfileAssetParameters `json:"parameters"`
	ReferenceURLs        []string                     `json:"referenceUrls"`
	ReferenceResourceIDs []string                     `json:"referenceResourceIds"`
	Status               string                       `json:"status"`
	License              *StyleProfileAssetLicense    `json:"license,omitempty"`
}

type StyleProfileAssetParameters struct {
	Sampler string   `json:"sampler"`
	Steps   *int     `json:"steps"`
	CFG     *float64 `json:"cfg"`
	Size    string   `json:"size"`
}

type StyleProfileAssetLicense struct {
	Commercial *bool  `json:"commercial,omitempty"`
	Note       string `json:"note,omitempty"`
	Source     string `json:"source,omitempty"`
	CapturedAt string `json:"capturedAt,omitempty"`
}

func ValidateStyleProfileJSON(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", nil
	}
	if len([]byte(trimmed)) > 256*1024 {
		return "", errors.New("项目画风资产配置过大")
	}
	var profile StyleProfileDocument
	if err := json.Unmarshal([]byte(trimmed), &profile); err != nil {
		return "", errors.New("项目画风资产配置不是合法 JSON")
	}
	if profile.SchemaVersion != 1 || strings.TrimSpace(profile.PresetID) == "" || strings.TrimSpace(profile.Title) == "" || strings.TrimSpace(profile.Prompt) == "" || profile.Revision < 1 {
		return "", errors.New("项目画风资产配置缺少必要字段")
	}
	if profile.Assets == nil {
		return "", errors.New("项目画风资产配置缺少 assets 数组")
	}
	if len(profile.Assets) > 20 {
		return "", errors.New("项目画风执行资产最多绑定 20 个")
	}
	if profile.ExecutionPolicy != "" && profile.ExecutionPolicy != "compatible-fallback" && profile.ExecutionPolicy != "strict-assets" {
		return "", errors.New("项目画风执行策略不支持")
	}
	if profile.Source != "builtin" && profile.Source != "user" && profile.Source != "external" {
		return "", errors.New("项目画风来源不支持")
	}
	if len(profile.Selection) > 20 {
		return "", errors.New("项目画风辅助标注最多 20 项")
	}
	for key, value := range profile.Selection {
		if strings.TrimSpace(key) == "" || len([]rune(key)) > 64 || len([]rune(value)) > 200 {
			return "", errors.New("项目画风辅助标注格式无效")
		}
	}
	assetIDs := make(map[string]struct{}, len(profile.Assets))
	for _, asset := range profile.Assets {
		if strings.TrimSpace(asset.ID) == "" || strings.TrimSpace(asset.Title) == "" || strings.TrimSpace(asset.Provider) == "" || !styleProfileValueAllowed(asset.Kind, "lora", "template", "reference", "prompt") || !styleProfileValueAllowed(asset.Status, "draft", "validated", "unavailable") {
			return "", errors.New("项目画风执行资产字段不完整")
		}
		if _, exists := assetIDs[asset.ID]; exists {
			return "", errors.New("项目画风执行资产 ID 不能重复")
		}
		assetIDs[asset.ID] = struct{}{}
		if asset.Weight != nil && (*asset.Weight < 0 || *asset.Weight > 2) {
			return "", errors.New("LoRA 权重必须在 0 到 2 之间")
		}
		if len(asset.BaseModels) > 20 {
			return "", errors.New("单个画风资产最多声明 20 个兼容模型")
		}
		if len(asset.TriggerWords) > 50 || len(asset.ReferenceURLs) > 20 || len(asset.ReferenceResourceIDs) > 20 {
			return "", errors.New("项目画风执行资产的触发词或参考图数量过多")
		}
		if asset.Parameters != nil {
			if asset.Parameters.Steps != nil && (*asset.Parameters.Steps < 1 || *asset.Parameters.Steps > 200) {
				return "", errors.New("画风资产 Steps 必须在 1 到 200 之间")
			}
			if asset.Parameters.CFG != nil && (*asset.Parameters.CFG < 0 || *asset.Parameters.CFG > 50) {
				return "", errors.New("画风资产 CFG 必须在 0 到 50 之间")
			}
		}
		if asset.Status == "validated" {
			switch asset.Kind {
			case "lora":
				if strings.TrimSpace(asset.SourceID) == "" && strings.TrimSpace(asset.SourceURL) == "" {
					return "", errors.New("已验证的 LoRA 必须填写来源资产 ID 或 URL")
				}
			case "template", "prompt":
				if strings.TrimSpace(asset.PromptFragment) == "" && len(NonEmptyStyleProfileStrings(asset.TriggerWords)) == 0 {
					return "", errors.New("已验证的模板或提示词模块必须填写提示词内容")
				}
			case "reference":
				if len(NonEmptyStyleProfileStrings(asset.ReferenceURLs)) == 0 && len(NonEmptyStyleProfileStrings(asset.ReferenceResourceIDs)) == 0 {
					return "", errors.New("已验证的参考图组必须绑定参考图")
				}
			}
		}
	}
	return trimmed, nil
}

func ValidateStyleProfilePreset(presetID string, profileJSON string) error {
	if strings.TrimSpace(profileJSON) == "" {
		return nil
	}
	var profile StyleProfileDocument
	if err := json.Unmarshal([]byte(profileJSON), &profile); err != nil {
		return errors.New("项目画风资产配置解析失败")
	}
	if strings.TrimSpace(presetID) == "" || strings.TrimSpace(profile.PresetID) != strings.TrimSpace(presetID) {
		return errors.New("项目画风预设与结构化快照不一致")
	}
	return nil
}

func NonEmptyStyleProfileStrings(values []string) []string {
	result := make([]string, 0, len(values))
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			result = append(result, trimmed)
		}
	}
	return result
}

func styleProfileValueAllowed(value string, allowed ...string) bool {
	for _, item := range allowed {
		if value == item {
			return true
		}
	}
	return false
}
