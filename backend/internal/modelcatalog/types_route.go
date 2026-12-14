package modelcatalog

import (
	"encoding/json"
	"time"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/outbound"
)

// LogicalModelGraph is the current revision, routes, and channel models for one
// front-end model. Persistence still lives in the repository.
type LogicalModelGraph struct {
	Model         model.LogicalModel
	Revision      *model.LogicalModelRevision
	Routes        []model.LogicalModelRoute
	ChannelModels []model.ChannelModel
}

type CachedLogicalModel struct {
	Model       model.LogicalModel
	Revision    model.LogicalModelRevision
	ProductSpec CapabilitySpec
	Defaults    map[string]any
	Routes      []CachedLogicalRoute
}

type CachedLogicalRoute struct {
	Route          model.LogicalModelRoute
	CapabilitySpec CapabilitySpec
	ChannelModel   model.ChannelModel
}

type RouteCatalog struct {
	LoadedAt       time.Time
	CatalogVersion int64
	Models         map[string]CachedLogicalModel
	Ordered        []string
}

type RoutedModel struct {
	LogicalModel model.LogicalModel
	Revision     model.LogicalModelRevision
	Route        model.LogicalModelRoute
	ChannelModel model.ChannelModel
	Variant      *model.ChannelModelVariant
	Defaults     map[string]any
}

type PublicLogicalModel struct {
	ID             string         `json:"id"`
	Code           string         `json:"code"`
	Name           string         `json:"name"`
	Icon           string         `json:"icon"`
	Description    string         `json:"description"`
	Capability     string         `json:"capability"`
	SortOrder      int            `json:"sortOrder"`
	LegacyModelIDs []string       `json:"legacyModelIds"`
	CapabilitySpec CapabilitySpec `json:"capabilitySpec"`
	// CapabilityProfiles 是创作端可见的匿名能力组合，不暴露其背后的供应线路关系。
	CapabilityProfiles []CapabilitySpec `json:"capabilityProfiles"`
	DefaultOptions     map[string]any   `json:"defaultOptions"`
	Available          bool             `json:"available"`
}

type ChannelHeader = outbound.OutboundHeader

type PublicChannelModelProfile struct {
	Model            string                     `json:"model"`
	DisplayName      string                     `json:"displayName"`
	Icon             string                     `json:"icon"`
	Capability       string                     `json:"capability"`
	Protocol         model.ChannelInterfaceType `json:"protocol"`
	InputModalities  []string                   `json:"inputModalities,omitempty"`
	CapabilityConfig *ModelCapabilityConfig     `json:"capabilityConfig,omitempty"`
}

type PublicModelChannel struct {
	ID               string                      `json:"id"`
	UserID           string                      `json:"userId"`
	Scope            model.ChannelScope          `json:"scope"`
	Enabled          bool                        `json:"enabled"`
	Name             string                      `json:"name"`
	PublicAlias      string                      `json:"publicAlias,omitempty"`
	SortOrder        int                         `json:"sortOrder"`
	BaseURL          string                      `json:"baseUrl"`
	APIKey           string                      `json:"apiKey"`
	APIFormat        string                      `json:"apiFormat"`
	ConcurrencyLimit int                         `json:"concurrencyLimit"`
	Models           []string                    `json:"models"`
	ModelProfiles    []PublicChannelModelProfile `json:"modelProfiles"`
	Headers          []ChannelHeader             `json:"headers,omitempty"`
	HasAPIKey        bool                        `json:"hasApiKey"`
	HasSecretKey     bool                        `json:"hasSecretKey"`
	CreatedAt        time.Time                   `json:"createdAt"`
	UpdatedAt        time.Time                   `json:"updatedAt"`
}

type ChannelModelCatalogItem struct {
	ID                       string                               `json:"id"`
	DisplayName              string                               `json:"displayName,omitempty"`
	ModelType                string                               `json:"modelType,omitempty"`
	SupportedEndpointTypes   []string                             `json:"supportedEndpointTypes,omitempty"`
	InputModalities          []string                             `json:"inputModalities,omitempty"`
	ReasoningEfforts         []string                             `json:"reasoningEfforts,omitempty"`
	DefaultParameters        ChannelModelCatalogDefaultParameters `json:"defaultParameters,omitempty"`
	Options                  ChannelModelCatalogOptions           `json:"options,omitempty"`
	SupportsImages           *bool                                `json:"supportsImages,omitempty"`
	MinImages                *int                                 `json:"minImages,omitempty"`
	MaxImages                *int                                 `json:"maxImages,omitempty"`
	ImageCapabilities        json.RawMessage                      `json:"imageCapabilities,omitempty"`
	ImageCapabilitiesVersion *string                              `json:"imageCapabilitiesVersion,omitempty"`
	VideoCapabilities        json.RawMessage                      `json:"videoCapabilities,omitempty"`
	VideoCapabilitiesVersion *string                              `json:"videoCapabilitiesVersion,omitempty"`
	VideoPricing             json.RawMessage                      `json:"videoPricing,omitempty"`
	Pricing                  json.RawMessage                      `json:"pricing,omitempty"`
	MediaCapabilities        json.RawMessage                      `json:"mediaCapabilities,omitempty"`
	MediaCapabilitiesVersion *string                              `json:"mediaCapabilitiesVersion,omitempty"`
	MediaProtocolVersion     string                               `json:"mediaProtocolVersion,omitempty"`
}

type ChannelModelCatalogDefaultParameters struct {
	AspectRatio     string `json:"aspectRatio,omitempty"`
	DurationSeconds string `json:"durationSeconds,omitempty"`
	Resolution      string `json:"resolution,omitempty"`
}

type ChannelModelCatalogOptions struct {
	AspectRatio     []ChannelModelCatalogOption `json:"aspectRatio,omitempty"`
	DurationSeconds []ChannelModelCatalogOption `json:"durationSeconds,omitempty"`
	Resolution      []ChannelModelCatalogOption `json:"resolution,omitempty"`
}

type FailureInfo struct {
	StatusCode              int
	RetryAfter              time.Duration
	SlotCode                string
	ImageThrottle           bool
	ImageRecovery           bool
	PreparationFailed       bool
	ExplicitRejection       bool
	TerminalProviderFailure bool
	Canceled                bool
}

type DispatchUncertainError struct{ Message string }

func (e DispatchUncertainError) Error() string { return e.Message }

type CatalogFetchError struct {
	StatusCode int
	Cause      error
}

func (e CatalogFetchError) Error() string {
	if e.Cause != nil {
		return e.Cause.Error()
	}
	return "catalog fetch failed"
}

func (e CatalogFetchError) Unwrap() error { return e.Cause }

type ImageSubmissionView struct {
	Found    bool
	Accepted bool
	Err      error
}
