package workspacesettings

import "strings"

// DefaultModelsView exposes the workspace's default model selections across
// capabilities without leaking any channel API keys.
// Available reports whether provider config was loaded so callers can
// distinguish an intentionally cleared empty string from an unavailable store.
type DefaultModelsView struct {
	Available        bool   `json:"available"`
	TextModel        string `json:"textModel"`
	ImageModel       string `json:"imageModel"`
	VideoModel       string `json:"videoModel"`
	AudioModel       string `json:"audioModel"`
	AssistantModel   string `json:"assistantModel"`
	MediaReviewModel string `json:"mediaReviewModel"`
}

// DefaultModelsPatch updates one or more default model selections.
type DefaultModelsPatch struct {
	TextModel        *string `json:"textModel,omitempty"`
	ImageModel       *string `json:"imageModel,omitempty"`
	VideoModel       *string `json:"videoModel,omitempty"`
	AudioModel       *string `json:"audioModel,omitempty"`
	AssistantModel   *string `json:"assistantModel,omitempty"`
	MediaReviewModel *string `json:"mediaReviewModel,omitempty"`
}

// NetworkProxyView summarizes the local network proxy mode without exposing proxy URLs or credentials.
type NetworkProxyView struct {
	Mode                    string `json:"mode"`
	EffectiveMode           string `json:"effectiveMode"`
	AutoConfigOnly          bool   `json:"autoConfigOnly"`
	AssistantRestarted      bool   `json:"assistantRestarted,omitempty"`
	AssistantRestartPending bool   `json:"assistantRestartPending,omitempty"`
}

// WebSearchSummary summarizes web search settings without exposing API keys.
type WebSearchSummary struct {
	Mode       string `json:"mode"`
	Provider   string `json:"provider,omitempty"`
	Configured bool   `json:"configured"`
}

// AutoDownloadView combines the toggle, resolved directory info, and whether
// the local backend automatically saves completed media outputs in the background.
type AutoDownloadView struct {
	Enabled          bool   `json:"enabled"`
	Directory        string `json:"directory"`
	DefaultDirectory string `json:"defaultDirectory"`
	CustomDirectory  string `json:"customDirectory,omitempty"`
	Available        bool   `json:"available"`
	BackendManaged   bool   `json:"backendManaged"`
}

// FullSnapshot is the unified workspace settings read model returned by
// GET/PATCH /api/workspace/settings, SSE updates, and workspace.settings.get/update.
type FullSnapshot struct {
	Revision              int64             `json:"revision"`
	Preferences           Preferences       `json:"preferences"`
	AutoDownload          AutoDownloadView  `json:"autoDownload"`
	NetworkProxy          NetworkProxyView  `json:"networkProxy"`
	CanvasDocumentLimitMB int64             `json:"canvasDocumentLimitMB"`
	DefaultModels         DefaultModelsView `json:"defaultModels"`
	WebSearch             *WebSearchSummary `json:"webSearch,omitempty"`
}

// FullUpdate is a partial update accepted by PATCH /api/workspace/settings and
// workspace.settings.update.
type FullUpdate struct {
	Theme                     *string             `json:"theme,omitempty"`
	TaskCompletionSound       *bool               `json:"taskCompletionSound,omitempty"`
	TaskCompletionSoundPreset *string             `json:"taskCompletionSoundPreset,omitempty"`
	TaskCompletionSoundVolume *int                `json:"taskCompletionSoundVolume,omitempty"`
	TaskWorkerConcurrency     *int                `json:"taskWorkerConcurrency,omitempty"`
	CloudSyncConcurrency      *int                `json:"cloudSyncConcurrency,omitempty"`
	VideoDefaultAudio         *string             `json:"videoDefaultAudio,omitempty"`
	AutoDownloadEnabled       *bool               `json:"autoDownloadEnabled,omitempty"`
	AutoDownloadDirectory     *string             `json:"autoDownloadDirectory,omitempty"`
	AutoDownloadUpdates       *bool               `json:"autoDownloadUpdates,omitempty"`
	CloseWindowBehavior       *string             `json:"closeWindowBehavior,omitempty"`
	CanvasMinimap             *bool               `json:"canvasMinimap,omitempty"`
	CanvasSnapToGrid          *bool               `json:"canvasSnapToGrid,omitempty"`
	CanvasShowConnections     *bool               `json:"canvasShowConnections,omitempty"`
	CanvasWheelBehavior       *string             `json:"canvasWheelBehavior,omitempty"`
	CanvasAgentFollow         *bool               `json:"canvasAgentFollow,omitempty"`
	CanvasMediaPerformance    *string             `json:"canvasMediaPerformance,omitempty"`
	LocalWhisperBaseURL       *string             `json:"localWhisperBaseUrl,omitempty"`
	CanvasDocumentLimitMB     *int64              `json:"canvasDocumentLimitMB,omitempty"`
	NetworkProxyMode          *string             `json:"networkProxyMode,omitempty"`
	DefaultModels             *DefaultModelsPatch `json:"defaultModels,omitempty"`
}

// HasPreferencePatch reports whether any field backed by workspace-preferences.json is present.
func (u FullUpdate) HasPreferencePatch() bool {
	return u.Theme != nil ||
		u.TaskCompletionSound != nil ||
		u.TaskCompletionSoundPreset != nil ||
		u.TaskCompletionSoundVolume != nil ||
		u.TaskWorkerConcurrency != nil ||
		u.CloudSyncConcurrency != nil ||
		u.VideoDefaultAudio != nil ||
		u.AutoDownloadEnabled != nil ||
		u.AutoDownloadDirectory != nil ||
		u.AutoDownloadUpdates != nil ||
		u.CloseWindowBehavior != nil ||
		u.CanvasMinimap != nil ||
		u.CanvasSnapToGrid != nil ||
		u.CanvasShowConnections != nil ||
		u.CanvasWheelBehavior != nil ||
		u.CanvasAgentFollow != nil ||
		u.CanvasMediaPerformance != nil ||
		u.LocalWhisperBaseURL != nil
}

// PreferencePatch extracts the subset stored in workspace-preferences.json.
func (u FullUpdate) PreferencePatch() Patch {
	return Patch{
		Theme:                     u.Theme,
		TaskCompletionSound:       u.TaskCompletionSound,
		TaskCompletionSoundPreset: u.TaskCompletionSoundPreset,
		TaskCompletionSoundVolume: u.TaskCompletionSoundVolume,
		TaskWorkerConcurrency:     u.TaskWorkerConcurrency,
		CloudSyncConcurrency:      u.CloudSyncConcurrency,
		VideoDefaultAudio:         u.VideoDefaultAudio,
		AutoDownloadEnabled:       u.AutoDownloadEnabled,
		AutoDownloadCustomDir:     u.AutoDownloadDirectory,
		AutoDownloadUpdates:       u.AutoDownloadUpdates,
		CloseWindowBehavior:       u.CloseWindowBehavior,
		CanvasMinimap:             u.CanvasMinimap,
		CanvasSnapToGrid:          u.CanvasSnapToGrid,
		CanvasShowConnections:     u.CanvasShowConnections,
		CanvasWheelBehavior:       u.CanvasWheelBehavior,
		CanvasAgentFollow:         u.CanvasAgentFollow,
		CanvasMediaPerformance:    u.CanvasMediaPerformance,
		LocalWhisperBaseURL:       u.LocalWhisperBaseURL,
	}
}

// RequiresApproval reports whether applying this update from the built-in
// assistant should require explicit owner confirmation (custom host directory
// writes, local Whisper URL, or network proxy mode changes).
func (u FullUpdate) RequiresApproval() bool {
	if u.NetworkProxyMode != nil && strings.TrimSpace(*u.NetworkProxyMode) != "" {
		return true
	}
	if u.AutoDownloadDirectory != nil && strings.TrimSpace(*u.AutoDownloadDirectory) != "" {
		return true
	}
	if u.LocalWhisperBaseURL != nil && strings.TrimSpace(*u.LocalWhisperBaseURL) != "" {
		return true
	}
	return false
}
