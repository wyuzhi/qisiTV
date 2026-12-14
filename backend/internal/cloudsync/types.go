package cloudsync

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/canvas"
)

const (
	SyncStateSynced    = "synced"
	SyncStateAhead     = "ahead"
	SyncStateBehind    = "behind"
	SyncStateDiverged  = "diverged"
	SyncStateLocalOnly = "local_only"
	SyncStateCloudOnly = "cloud_only"

	ReasonNotConnected               = "cloud_sync_not_connected"
	ReasonRevisionConflict           = "sync_revision_conflict"
	ReasonIntegrityFailed            = "sync_integrity_failed"
	ReasonQuotaExceeded              = "sync_quota_exceeded"
	ReasonMemberStorageQuotaExceeded = "sync_member_storage_quota_exceeded"
	ReasonDownloadQuotaExceeded      = "sync_download_quota_exceeded"
	ReasonMembershipExpired          = "sync_membership_expired"
)

// CanvasApplier routes all local canvas/drawing/snapshot writes through the
// canonical canvas domain (storage lock, CAS, payload validation, viewport
// preservation, tombstone checks, and drawing reconciliation).
type CanvasApplier interface {
	ApplySyncedCanvasDocument(userID string, input canvas.ApplySyncedCanvasInput) (canvas.ApplySyncedCanvasResult, error)
}

// FlexID unmarshals either a JSON string or JSON number into a string ID.
type FlexID string

func (f *FlexID) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*f = ""
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*f = FlexID(strings.TrimSpace(s))
		return nil
	}
	var n json.Number
	if err := json.Unmarshal(trimmed, &n); err != nil {
		return err
	}
	*f = FlexID(strings.TrimSpace(n.String()))
	return nil
}

func (f FlexID) MarshalJSON() ([]byte, error) {
	return json.Marshal(string(f))
}

func (f FlexID) String() string { return string(f) }

// FlexTime unmarshals RFC3339 strings, SQL datetime strings, or Unix timestamps
// (seconds or milliseconds) into UTC time and marshals as RFC3339.
type FlexTime struct {
	time.Time
}

func (ft *FlexTime) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		ft.Time = time.Time{}
		return nil
	}
	if trimmed[0] == '"' {
		var raw string
		if err := json.Unmarshal(trimmed, &raw); err != nil {
			return err
		}
		raw = strings.TrimSpace(raw)
		if raw == "" {
			ft.Time = time.Time{}
			return nil
		}
		for _, layout := range []string{
			time.RFC3339Nano,
			time.RFC3339,
			"2006-01-02 15:04:05.999999999Z07:00",
			"2006-01-02 15:04:05",
		} {
			if parsed, err := time.Parse(layout, raw); err == nil {
				ft.Time = parsed.UTC()
				return nil
			}
		}
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
			ft.Time = unixToUTC(v)
			return nil
		}
		return fmt.Errorf("invalid timestamp %q", raw)
	}
	var v int64
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return err
	}
	if v <= 0 {
		ft.Time = time.Time{}
		return nil
	}
	ft.Time = unixToUTC(v)
	return nil
}

func (ft FlexTime) MarshalJSON() ([]byte, error) {
	if ft.IsZero() {
		return []byte("null"), nil
	}
	return json.Marshal(ft.Time.UTC().Format(time.RFC3339))
}

func unixToUTC(v int64) time.Time {
	if v > 1_000_000_000_000 {
		return time.UnixMilli(v).UTC()
	}
	return time.Unix(v, 0).UTC()
}

// Credential supplies the remote BeefTV sync server origin and bearer token.
type Credential struct {
	Origin      string
	APIKey      string
	AccountName string
	TeamID      string
}

// WithTeam returns a shallow copy scoped to a specific team space ("" = personal).
func (c Credential) WithTeam(teamID string) Credential {
	c.TeamID = strings.TrimSpace(teamID)
	return c
}

// CredentialProvider resolves active cloud sync credentials.
type CredentialProvider interface {
	ResolveCloudSyncCredential() (Credential, error)
}

// StaticCredentialProvider provides fixed credentials for CLI tools and tests.
type StaticCredentialProvider struct {
	Origin      string
	APIKey      string
	AccountName string
}

func (p StaticCredentialProvider) ResolveCloudSyncCredential() (Credential, error) {
	if strings.TrimSpace(p.Origin) == "" || strings.TrimSpace(p.APIKey) == "" {
		return Credential{}, ErrNotConnected()
	}
	return Credential{
		Origin:      strings.TrimSpace(p.Origin),
		APIKey:      strings.TrimSpace(p.APIKey),
		AccountName: strings.TrimSpace(p.AccountName),
	}, nil
}

// BeefTVCredentialProvider adapts *beeftv.Service without coupling to app.
type BeefTVCredentialProvider struct {
	service *beeftv.Service
}

func NewBeefTVCredentialProvider(service *beeftv.Service) *BeefTVCredentialProvider {
	return &BeefTVCredentialProvider{service: service}
}

func (p *BeefTVCredentialProvider) ResolveCloudSyncCredential() (Credential, error) {
	if p == nil || p.service == nil || !p.service.HasManagedCredential() {
		return Credential{}, ErrNotConnected()
	}
	cred, err := p.service.Resolve()
	if err != nil {
		return Credential{}, err
	}
	origin := strings.TrimSpace(cred.BaseURL)
	if origin == "" {
		origin = p.service.Origin()
	}
	if origin == "" || strings.TrimSpace(cred.APIKey) == "" {
		return Credential{}, ErrNotConnected()
	}
	return Credential{
		Origin:      origin,
		APIKey:      strings.TrimSpace(cred.APIKey),
		AccountName: strings.TrimSpace(cred.AccountEmail),
	}, nil
}

// ActiveSpaceSummary reports the unified active workspace & official compute billing pool.
type ActiveSpaceSummary struct {
	Mode                        string                    `json:"mode"` // "personal" | "team"
	ActiveTeamID                string                    `json:"activeTeamId,omitempty"`
	ActiveTeamName              string                    `json:"activeTeamName,omitempty"`
	InvalidReason               string                    `json:"invalidReason,omitempty"`
	PersonalBalanceCNY          string                    `json:"personalBalanceCny,omitempty"`
	ActiveTeamBalanceCNY        string                    `json:"activeTeamBalanceCny,omitempty"`
	ActiveTeamRemainingLimitCNY string                    `json:"activeTeamRemainingLimitCny,omitempty"`
	Teams                       []beeftv.TeamSpaceSummary `json:"teams,omitempty"`
}

// SpaceSwitcher is optionally implemented by CredentialProvider (BeefTVCredentialProvider)
// so CloudSync / operations can inspect and switch the active workspace & billing pool.
type SpaceSwitcher interface {
	ActiveSpaceSummary() ActiveSpaceSummary
	SetActiveSpace(ctx context.Context, teamID string) (ActiveSpaceSummary, error)
}

func activeSpaceSummaryFromBeefTV(summary beeftv.Summary) ActiveSpaceSummary {
	activeTeamID := strings.TrimSpace(summary.ActiveTeamID)
	mode := "personal"
	activeTeamBalance := ""
	activeTeamRemaining := ""
	if activeTeamID != "" {
		mode = "team"
		for _, team := range summary.Teams {
			if strings.TrimSpace(team.ID) != activeTeamID {
				continue
			}
			activeTeamBalance = strings.TrimSpace(team.BalanceCNY)
			if team.HasLimit {
				activeTeamRemaining = strings.TrimSpace(team.RemainingLimitCNY)
			}
			break
		}
	}
	return ActiveSpaceSummary{
		Mode:                        mode,
		ActiveTeamID:                activeTeamID,
		ActiveTeamName:              strings.TrimSpace(summary.ActiveTeamName),
		InvalidReason:               strings.TrimSpace(summary.ActiveTeamInvalidReason),
		PersonalBalanceCNY:          strings.TrimSpace(summary.BalanceCNY),
		ActiveTeamBalanceCNY:        activeTeamBalance,
		ActiveTeamRemainingLimitCNY: activeTeamRemaining,
		Teams:                       summary.Teams,
	}
}

func (p *BeefTVCredentialProvider) ActiveSpaceSummary() ActiveSpaceSummary {
	if p == nil || p.service == nil {
		return ActiveSpaceSummary{Mode: "personal"}
	}
	return activeSpaceSummaryFromBeefTV(p.service.Status())
}

func (p *BeefTVCredentialProvider) SetActiveSpace(ctx context.Context, teamID string) (ActiveSpaceSummary, error) {
	if p == nil || p.service == nil || !p.service.HasManagedCredential() {
		return ActiveSpaceSummary{Mode: "personal"}, ErrNotConnected()
	}
	summary, err := p.service.SetActiveSpace(ctx, teamID)
	if err != nil {
		return activeSpaceSummaryFromBeefTV(summary), err
	}
	return activeSpaceSummaryFromBeefTV(summary), nil
}

// SyncSpaceSummary describes one accessible personal or team cloud sync space.
type SyncSpaceSummary struct {
	SpaceType                 string `json:"space_type"`
	TeamID                    string `json:"team_id"`
	Name                      string `json:"name"`
	Role                      string `json:"role"`
	PlanCode                  string `json:"plan_code"`
	PlanName                  string `json:"plan_name"`
	PlanStatus                string `json:"plan_status"`
	QuotaBytes                int64  `json:"quota_bytes"`
	UsedBytes                 int64  `json:"used_bytes"`
	MemberStorageLimitBytes   int64  `json:"member_storage_limit_bytes,omitempty"`
	MemberStorageUsedBytes    int64  `json:"member_storage_used_bytes,omitempty"`
	MonthlyDownloadLimitBytes int64  `json:"monthly_download_limit_bytes"`
	MonthlyDownloadUsedBytes  int64  `json:"monthly_download_used_bytes"`
	CanvasCount               int64  `json:"canvas_count"`
	CanWrite                  bool   `json:"can_write"`
	CanPurgeTrash             bool   `json:"can_purge_trash"`
}

// SyncStatus combines remote /v1/beeftv/sync/status with local state counts.
type SyncStatus struct {
	Connected                 bool               `json:"connected"`
	Enabled                   bool               `json:"enabled"`
	UserID                    FlexID             `json:"user_id"`
	Username                  string             `json:"username"`
	SpaceType                 string             `json:"space_type,omitempty"`
	TeamID                    string             `json:"team_id,omitempty"`
	SpaceName                 string             `json:"space_name,omitempty"`
	Role                      string             `json:"role,omitempty"`
	PlanCode                  string             `json:"plan_code,omitempty"`
	PlanName                  string             `json:"plan_name,omitempty"`
	PlanStatus                string             `json:"plan_status,omitempty"`
	QuotaBytes                int64              `json:"quota_bytes"`
	UsedBytes                 int64              `json:"used_bytes"`
	PendingBytes              int64              `json:"pending_bytes"`
	RemainingBytes            int64              `json:"remaining_bytes"`
	MemberStorageLimitBytes   int64              `json:"member_storage_limit_bytes,omitempty"`
	MemberStorageUsedBytes    int64              `json:"member_storage_used_bytes,omitempty"`
	MonthlyDownloadLimitBytes int64              `json:"monthly_download_limit_bytes,omitempty"`
	MonthlyDownloadUsedBytes  int64              `json:"monthly_download_used_bytes,omitempty"`
	UsageMonth                string             `json:"usage_month,omitempty"`
	CanWrite                  *bool              `json:"can_write,omitempty"`
	CanPurgeTrash             *bool              `json:"can_purge_trash,omitempty"`
	MaxBlobBytes              int64              `json:"max_blob_bytes"`
	BlobCount                 int                `json:"blob_count"`
	CanvasCount               int                `json:"canvas_count"`
	TrashCanvasCount          int                `json:"trash_canvas_count"`
	TrashRetentionHours       int                `json:"trash_retention_hours"`
	ServerTime                FlexTime           `json:"server_time,omitempty"`
	DeviceName                string             `json:"device_name"`
	LocalSyncedCount          int                `json:"local_synced_count"`
	Spaces                    []SyncSpaceSummary `json:"spaces,omitempty"`
}

type TrashPurgeResult struct {
	PurgedCanvases int   `json:"purged_canvases"`
	FreedBlobs     int   `json:"freed_blobs"`
	FreedBytes     int64 `json:"freed_bytes"`
	UsedBytes      int64 `json:"used_bytes"`
	QuotaBytes     int64 `json:"quota_bytes"`
}

type PresignUploadItem struct {
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"size_bytes"`
	MimeType  string `json:"mime_type"`
}

type PresignUploadRequest struct {
	Items []PresignUploadItem `json:"items"`
}

type PresignUploadResultItem struct {
	SHA256           string            `json:"sha256"`
	Exists           bool              `json:"exists"`
	ObjectKey        string            `json:"object_key,omitempty"`
	SizeBytes        int64             `json:"size_bytes,omitempty"`
	MimeType         string            `json:"mime_type,omitempty"`
	UploadURL        string            `json:"upload_url,omitempty"`
	Method           string            `json:"method,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	ExpiresAt        FlexTime          `json:"expires_at,omitempty"`
	ExpiresInSeconds int               `json:"expires_in_seconds,omitempty"`
}

type PresignUploadResponse struct {
	Items        []PresignUploadResultItem `json:"items"`
	QuotaBytes   int64                     `json:"quota_bytes,omitempty"`
	UsedBytes    int64                     `json:"used_bytes,omitempty"`
	PendingBytes int64                     `json:"pending_bytes,omitempty"`
}

type ConfirmBlobsRequest struct {
	SHA256s []string `json:"sha256s"`
}

type ConfirmBlobsResponse struct {
	Confirmed  []string `json:"confirmed"`
	Missing    []string `json:"missing"`
	UsedBytes  int64    `json:"used_bytes"`
	QuotaBytes int64    `json:"quota_bytes"`
}

type PresignDownloadRequest struct {
	SHA256s []string `json:"sha256s"`
}

type PresignDownloadItem struct {
	SHA256      string   `json:"sha256"`
	DownloadURL string   `json:"download_url,omitempty"`
	URL         string   `json:"url,omitempty"`
	SizeBytes   int64    `json:"size_bytes,omitempty"`
	MimeType    string   `json:"mime_type,omitempty"`
	ExpiresAt   FlexTime `json:"expires_at,omitempty"`
}

type PresignDownloadResponse struct {
	URLs             map[string]string     `json:"urls"`
	Items            []PresignDownloadItem `json:"items,omitempty"`
	Missing          []string              `json:"missing"`
	ExpiresInSeconds int                   `json:"expires_in_seconds"`
}

type SyncDrawingRef struct {
	DrawingID         string `json:"drawing_id"`
	Engine            string `json:"engine"`
	Revision          int64  `json:"revision"`
	SnapshotJSON      string `json:"snapshot_json"`
	ShapeCount        int    `json:"shape_count"`
	PageCount         int    `json:"page_count"`
	PreviewResourceID string `json:"preview_resource_id,omitempty"`
	RenderResourceID  string `json:"render_resource_id,omitempty"`
	RenderPageID      string `json:"render_page_id,omitempty"`
	RenderWidth       int    `json:"render_width,omitempty"`
	RenderHeight      int    `json:"render_height,omitempty"`
	RenderMimeType    string `json:"render_mime_type,omitempty"`
	RenderBackground  string `json:"render_background,omitempty"`
	RenderStorageKey  string `json:"render_storage_key,omitempty"`
}

type SyncResourceRef struct {
	ResourceID string `json:"resource_id"`
	SHA256     string `json:"sha256"`
	SizeBytes  int64  `json:"size_bytes"`
	MimeType   string `json:"mime_type"`
	Kind       string `json:"kind"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	DurationMs int64  `json:"duration_ms,omitempty"`
	ObjectKey  string `json:"object_key,omitempty"`
}

type CloudCanvasSummary struct {
	CanvasID         string   `json:"canvas_id"`
	Title            string   `json:"title"`
	FolderID         string   `json:"folder_id,omitempty"`
	FolderName       string   `json:"folder_name,omitempty"`
	CloudRevision    int64    `json:"cloud_revision"`
	ContentHash      string   `json:"content_hash"`
	LastEditorUserID FlexID   `json:"last_editor_user_id"`
	LastEditorName   string   `json:"last_editor_name"`
	LastDeviceName   string   `json:"last_device_name"`
	ResourceCount    int      `json:"resource_count"`
	Deleted          bool     `json:"deleted"`
	UpdatedAt        FlexTime `json:"updated_at"`
	CreatedAt        FlexTime `json:"created_at"`
}

type CloudCanvasDetail struct {
	CanvasID         string            `json:"canvas_id"`
	Title            string            `json:"title"`
	FolderID         string            `json:"folder_id,omitempty"`
	FolderName       string            `json:"folder_name,omitempty"`
	CloudRevision    int64             `json:"cloud_revision"`
	ContentHash      string            `json:"content_hash"`
	PayloadJSON      string            `json:"payload_json"`
	Drawings         []SyncDrawingRef  `json:"drawings"`
	Resources        []SyncResourceRef `json:"resources"`
	LastEditorUserID FlexID            `json:"last_editor_user_id"`
	LastEditorName   string            `json:"last_editor_name"`
	LastDeviceName   string            `json:"last_device_name"`
	Deleted          bool              `json:"deleted"`
	UpdatedAt        FlexTime          `json:"updated_at"`
	CreatedAt        FlexTime          `json:"created_at"`
}

type PutCanvasRequest struct {
	BaseRevision int64             `json:"base_revision"`
	Title        string            `json:"title"`
	FolderID     *string           `json:"folder_id,omitempty"`
	FolderName   *string           `json:"folder_name,omitempty"`
	PayloadJSON  string            `json:"payload_json"`
	Drawings     []SyncDrawingRef  `json:"drawings"`
	Resources    []SyncResourceRef `json:"resources"`
	DeviceName   string            `json:"device_name"`
	Summary      string            `json:"summary"`
}

type PutCanvasResponse struct {
	CanvasID       string   `json:"canvas_id"`
	CloudRevision  int64    `json:"cloud_revision"`
	ContentHash    string   `json:"content_hash"`
	LastEditorName string   `json:"last_editor_name"`
	LastDeviceName string   `json:"last_device_name"`
	UpdatedAt      FlexTime `json:"updated_at"`
}

type ConflictInfo struct {
	CanvasID          string   `json:"canvas_id"`
	ServerRevision    int64    `json:"server_revision"`
	ServerContentHash string   `json:"server_content_hash"`
	ServerEditorName  string   `json:"server_editor_name"`
	ServerDeviceName  string   `json:"server_device_name"`
	ServerUpdatedAt   FlexTime `json:"server_updated_at"`
}

type ConflictError struct {
	Message string
	Info    ConflictInfo
}

func (e *ConflictError) Error() string {
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return fmt.Sprintf("云端画布已更新至版本 v%d，存在版本冲突", e.Info.ServerRevision)
}

type SyncRevisionSummary struct {
	CloudRevision int64    `json:"cloud_revision"`
	Title         string   `json:"title"`
	Summary       string   `json:"summary"`
	ContentHash   string   `json:"content_hash"`
	ActorUserID   FlexID   `json:"actor_user_id"`
	ActorName     string   `json:"actor_name"`
	DeviceName    string   `json:"device_name"`
	ResourceCount int      `json:"resource_count"`
	CreatedAt     FlexTime `json:"created_at"`
}

type SyncRevisionDetail struct {
	CloudRevision int64             `json:"cloud_revision"`
	Title         string            `json:"title"`
	FolderID      string            `json:"folder_id,omitempty"`
	FolderName    string            `json:"folder_name,omitempty"`
	PayloadJSON   string            `json:"payload_json"`
	Drawings      []SyncDrawingRef  `json:"drawings"`
	Resources     []SyncResourceRef `json:"resources"`
	ContentHash   string            `json:"content_hash"`
	Summary       string            `json:"summary"`
	ActorName     string            `json:"actor_name"`
	DeviceName    string            `json:"device_name"`
	CreatedAt     FlexTime          `json:"created_at"`
}

// MergedCanvasItem is the combined local + cloud view returned to the desktop UI.
type MergedCanvasItem struct {
	CanvasID           string     `json:"canvasId"`
	Title              string     `json:"title"`
	FolderID           string     `json:"folderId,omitempty"`
	FolderName         string     `json:"folderName,omitempty"`
	SyncState          string     `json:"syncState"`
	LocalExists        bool       `json:"localExists"`
	CloudExists        bool       `json:"cloudExists"`
	LocalRevision      int64      `json:"localRevision"`
	CloudRevision      int64      `json:"cloudRevision"`
	LastSyncedCloudRev int64      `json:"lastSyncedCloudRev"`
	LastSyncedLocalRev int64      `json:"lastSyncedLocalRev"`
	LastSyncedAt       *time.Time `json:"lastSyncedAt,omitempty"`
	LocalUpdatedAt     *time.Time `json:"localUpdatedAt,omitempty"`
	CloudUpdatedAt     *time.Time `json:"cloudUpdatedAt,omitempty"`
	LastEditorName     string     `json:"lastEditorName,omitempty"`
	LastDeviceName     string     `json:"lastDeviceName,omitempty"`
	ResourceCount      int        `json:"resourceCount"`
	LastError          string     `json:"lastError,omitempty"`
	TeamID             string     `json:"teamId,omitempty"`
	SyncedElsewhere    bool       `json:"syncedElsewhere,omitempty"`
	SyncedTeamID       string     `json:"syncedTeamId,omitempty"`
}

type ConflictNodeInfo struct {
	OriginalNodeID  string `json:"originalNodeId"`
	ConflictNodeID  string `json:"conflictNodeId"`
	ConflictFrameID string `json:"conflictFrameId,omitempty"`
	OriginalTitle   string `json:"originalTitle"`
	ConflictTitle   string `json:"conflictTitle"`
	Author          string `json:"author"`
}

type PushOptions struct {
	AutoResolve bool   `json:"autoResolve"`
	Summary     string `json:"summary,omitempty"`
	ActorLabel  string `json:"actorLabel,omitempty"`
	TeamID      string `json:"teamId,omitempty"`
}

type PushResult struct {
	CanvasID           string             `json:"canvasId"`
	Title              string             `json:"title"`
	CloudRevision      int64              `json:"cloudRevision"`
	LocalRevision      int64              `json:"localRevision"`
	ContentHash        string             `json:"contentHash"`
	UploadedBlobs      int                `json:"uploadedBlobs"`
	ReusedBlobs        int                `json:"reusedBlobs"`
	SyncedSessions     int                `json:"syncedSessions"`
	SessionSyncWarning string             `json:"sessionSyncWarning,omitempty"`
	Merged             bool               `json:"merged"`
	ConflictCount      int                `json:"conflictCount"`
	ConflictNodes      []ConflictNodeInfo `json:"conflictNodes,omitempty"`
	UpdatedAt          time.Time          `json:"updatedAt"`
}

type PullOptions struct {
	ForceOverwrite bool   `json:"forceOverwrite"`
	ActorLabel     string `json:"actorLabel,omitempty"`
	TeamID         string `json:"teamId,omitempty"`
}

type PullResult struct {
	CanvasID           string             `json:"canvasId"`
	Title              string             `json:"title"`
	CloudRevision      int64              `json:"cloudRevision"`
	LocalRevision      int64              `json:"localRevision"`
	ContentHash        string             `json:"contentHash"`
	DownloadedBlobs    int                `json:"downloadedBlobs"`
	ReusedBlobs        int                `json:"reusedBlobs"`
	SyncedSessions     int                `json:"syncedSessions"`
	SessionSyncWarning string             `json:"sessionSyncWarning,omitempty"`
	Merged             bool               `json:"merged"`
	ConflictCount      int                `json:"conflictCount"`
	ConflictNodes      []ConflictNodeInfo `json:"conflictNodes,omitempty"`
	UpdatedAt          time.Time          `json:"updatedAt"`
}

type RestoreResult struct {
	CanvasID         string    `json:"canvasId"`
	Title            string    `json:"title"`
	RestoredCloudRev int64     `json:"restoredCloudRev"`
	CloudRevision    int64     `json:"cloudRevision"`
	LocalRevision    int64     `json:"localRevision"`
	DownloadedBlobs  int       `json:"downloadedBlobs"`
	ReusedBlobs      int       `json:"reusedBlobs"`
	UpdatedAt        time.Time `json:"updatedAt"`
}

// ---------------------------------------------------------------------------
// Personal Safe Preferences Sync (strictly UX + assistant personalization only)
// ---------------------------------------------------------------------------

const SafePreferencesSchemaVersion = 1

type SafeWorkspacePreferences struct {
	Theme                     string `json:"theme"`
	TaskCompletionSound       bool   `json:"taskCompletionSound"`
	TaskCompletionSoundPreset string `json:"taskCompletionSoundPreset"`
	TaskCompletionSoundVolume int    `json:"taskCompletionSoundVolume"`
	VideoDefaultAudio         string `json:"videoDefaultAudio"`
	CanvasMinimap             bool   `json:"canvasMinimap"`
	CanvasSnapToGrid          bool   `json:"canvasSnapToGrid"`
	CanvasShowConnections     bool   `json:"canvasShowConnections"`
	CanvasWheelBehavior       string `json:"canvasWheelBehavior"`
	CanvasAgentFollow         bool   `json:"canvasAgentFollow"`
}

type SafeAssistantPrompt struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Content     string `json:"content"`
}

type SafeAssistantPersonalization struct {
	Instructions string                `json:"instructions"`
	Prompts      []SafeAssistantPrompt `json:"prompts"`
}

// SafePreferencesPayload is the strict allowlist of cross-device client
// preferences. Credentials, API keys, local paths, proxies, hardware/concurrency
// settings, and auto-approval relaxations are intentionally excluded.
type SafePreferencesPayload struct {
	SchemaVersion int                          `json:"schemaVersion"`
	Workspace     SafeWorkspacePreferences     `json:"workspace"`
	Assistant     SafeAssistantPersonalization `json:"assistant"`
}

type RemotePreferencesResponse struct {
	Exists         bool            `json:"exists"`
	Revision       int64           `json:"revision"`
	ContentHash    string          `json:"content_hash"`
	Preferences    json.RawMessage `json:"preferences,omitempty"`
	LastDeviceName string          `json:"last_device_name"`
	UpdatedAt      FlexTime        `json:"updated_at,omitempty"`
}

type PutPreferencesRequest struct {
	BaseRevision int64           `json:"base_revision"`
	Force        bool            `json:"force"`
	Preferences  json.RawMessage `json:"preferences"`
	DeviceName   string          `json:"device_name"`
}

type PreferencesSyncStatus struct {
	Connected          bool       `json:"connected"`
	SyncState          string     `json:"syncState"`
	LocalHash          string     `json:"localHash"`
	CloudExists        bool       `json:"cloudExists"`
	CloudRevision      int64      `json:"cloudRevision"`
	CloudHash          string     `json:"cloudHash,omitempty"`
	LastSyncedRevision int64      `json:"lastSyncedRevision"`
	LastSyncedAt       *time.Time `json:"lastSyncedAt,omitempty"`
	CloudUpdatedAt     *time.Time `json:"cloudUpdatedAt,omitempty"`
	LastDeviceName     string     `json:"lastDeviceName,omitempty"`
	HasInstructions    bool       `json:"hasInstructions"`
	PromptCount        int        `json:"promptCount"`
}

// ---------------------------------------------------------------------------
// Canvas-Scoped Portable Pi Durable Assistant Session Sync
// ---------------------------------------------------------------------------

type RemoteCanvasSessionItem struct {
	SessionID      string          `json:"session_id"`
	IsCurrent      bool            `json:"is_current"`
	Title          string          `json:"title"`
	TurnCount      int             `json:"turn_count"`
	Revision       int64           `json:"revision"`
	ContentHash    string          `json:"content_hash"`
	Payload        json.RawMessage `json:"payload,omitempty"`
	LastDeviceName string          `json:"last_device_name"`
	CreatedAt      FlexTime        `json:"created_at,omitempty"`
	UpdatedAt      FlexTime        `json:"updated_at,omitempty"`
}

type RemoteCanvasSessionListResponse struct {
	CanvasID string                    `json:"canvas_id"`
	Items    []RemoteCanvasSessionItem `json:"items"`
}

type PutCanvasSessionRequest struct {
	BaseRevision int64           `json:"base_revision"`
	Force        bool            `json:"force,omitempty"`
	IsCurrent    bool            `json:"is_current"`
	Title        string          `json:"title"`
	TurnCount    int             `json:"turn_count"`
	DeviceName   string          `json:"device_name"`
	Payload      json.RawMessage `json:"payload"`
}

type PortableSessionExport struct {
	SessionID   string          `json:"sessionId"`
	IsCurrent   bool            `json:"isCurrent"`
	Title       string          `json:"title"`
	TurnCount   int             `json:"turnCount"`
	ContentHash string          `json:"contentHash"`
	UpdatedAt   string          `json:"updatedAt,omitempty"`
	Payload     json.RawMessage `json:"payload"`
}

type PortableSessionImportResult struct {
	Imported          int    `json:"imported"`
	SkippedUnchanged  int    `json:"skippedUnchanged"`
	SkippedBusy       int    `json:"skippedBusy"`
	SkippedLocalNewer int    `json:"skippedLocalNewer"`
	SkippedFailed     int    `json:"skippedFailed"`
	CurrentSessionID  string `json:"currentSessionId,omitempty"`
}

// AssistantSessionBridge connects cloudsync to the local Pi Durable agent-host
// without coupling cloudsync to process management or handler packages.
type AssistantSessionBridge interface {
	ExportCanvasSessions(ctx context.Context, canvasID string, limit int) ([]PortableSessionExport, error)
	ImportCanvasSessions(ctx context.Context, canvasID string, sessions []PortableSessionExport) (PortableSessionImportResult, error)
}
