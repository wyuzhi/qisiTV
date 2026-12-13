package cloudsync

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"infinite-canvas/backend/internal/assistantpersonalization"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/workspacesettings"
)

const preferencesSyncStateFileName = "cloud-sync-preferences-state.json"

type localPreferencesSyncState struct {
	AccountKey         string     `json:"accountKey,omitempty"`
	LastSyncedRevision int64      `json:"lastSyncedRevision"`
	LastSyncedHash     string     `json:"lastSyncedHash"`
	LastSyncedAt       *time.Time `json:"lastSyncedAt,omitempty"`
}

func preferencesAccountKey(cred Credential) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(cred.Origin) + "\x00" + strings.TrimSpace(cred.APIKey)))
	return hex.EncodeToString(sum[:12])
}

func (s *Service) SetPreferencesSources(dataDir string, ws *workspacesettings.Service, ap *assistantpersonalization.Service) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.prefsStateDir = strings.TrimSpace(dataDir)
	s.workspaceSettings = ws
	s.personalization = ap
	s.mu.Unlock()
}

func (s *Service) getPreferencesSources() (string, *workspacesettings.Service, *assistantpersonalization.Service) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.prefsStateDir, s.workspaceSettings, s.personalization
}

// BuildSafePreferencesPayload extracts ONLY the explicitly allowlisted UX and
// assistant personalization fields. Secrets, API keys, local paths, proxies,
// concurrency limits, and auto-approval relaxations are never read or serialized.
func BuildSafePreferencesPayload(ws *workspacesettings.Service, ap *assistantpersonalization.Service) (SafePreferencesPayload, error) {
	wsPrefs := workspacesettings.DefaultPreferences()
	if ws != nil {
		snap, err := ws.Get()
		if err != nil {
			return SafePreferencesPayload{}, fmt.Errorf("读取本地工作区偏好失败: %w", err)
		}
		wsPrefs = snap.Preferences
	}
	var instructions string
	var prompts []SafeAssistantPrompt
	if ap != nil {
		snap, err := ap.Get()
		if err != nil {
			return SafePreferencesPayload{}, fmt.Errorf("读取助手个性化配置失败: %w", err)
		}
		if strings.TrimSpace(snap.InstructionsError) != "" {
			return SafePreferencesPayload{}, kernel.BadAuthRequest("本地 AGENTS.md 当前无法正常读取，已阻止同步以免覆盖其他设备")
		}
		if snap.InstructionsTruncated {
			return SafePreferencesPayload{}, kernel.BadAuthRequest("本地 AGENTS.md 超过大小上限而被截断，请先精简后再同步，避免丢失内容")
		}
		instructions = snap.Instructions
		prompts = make([]SafeAssistantPrompt, 0, len(snap.Prompts))
		for _, p := range snap.Prompts {
			if p.Truncated {
				return SafePreferencesPayload{}, kernel.BadAuthRequest(fmt.Sprintf("本地快捷指令 /%s 超过大小上限而被截断，请先精简后再同步", strings.TrimSpace(p.Name)))
			}
			prompts = append(prompts, SafeAssistantPrompt{
				Name:        strings.ToLower(strings.TrimSpace(p.Name)),
				Description: p.Description,
				Content:     p.Content,
			})
		}
		sort.Slice(prompts, func(i, j int) bool {
			return prompts[i].Name < prompts[j].Name
		})
	} else {
		prompts = []SafeAssistantPrompt{}
	}
	return SafePreferencesPayload{
		SchemaVersion: SafePreferencesSchemaVersion,
		Workspace: SafeWorkspacePreferences{
			Theme:                     wsPrefs.Theme,
			TaskCompletionSound:       wsPrefs.TaskCompletionSound,
			TaskCompletionSoundPreset: wsPrefs.TaskCompletionSoundPreset,
			TaskCompletionSoundVolume: wsPrefs.TaskCompletionSoundVolume,
			VideoDefaultAudio:         wsPrefs.VideoDefaultAudio,
			CanvasMinimap:             wsPrefs.CanvasMinimap,
			CanvasSnapToGrid:          wsPrefs.CanvasSnapToGrid,
			CanvasShowConnections:     wsPrefs.CanvasShowConnections,
			CanvasWheelBehavior:       wsPrefs.CanvasWheelBehavior,
			CanvasAgentFollow:         wsPrefs.CanvasAgentFollow,
		},
		Assistant: SafeAssistantPersonalization{
			Instructions: instructions,
			Prompts:      prompts,
		},
	}, nil
}

// canonicalizeJSONObjectBytes normalizes a JSON object into deterministic
// key-sorted compact JSON with HTML escaping disabled (matching both JS
// JSON.stringify and the cloud-sync server's normalizeCloudSyncJSONObject)
// and computes its SHA-256 hex digest.
func canonicalizeJSONObjectBytes(raw []byte) ([]byte, string, error) {
	var generic map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&generic); err != nil || generic == nil {
		return nil, "", fmt.Errorf("invalid json object")
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(generic); err != nil {
		return nil, "", err
	}
	canonical := bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
	sum := sha256.Sum256(canonical)
	return canonical, hex.EncodeToString(sum[:]), nil
}

// MarshalCanonicalSafePreferences marshals the allowlisted payload into
// deterministic canonical JSON (sorted object keys, no HTML escaping) so local
// and server SHA-256 content hashes always match.
func MarshalCanonicalSafePreferences(payload SafePreferencesPayload) ([]byte, string, error) {
	if payload.Assistant.Prompts == nil {
		payload.Assistant.Prompts = []SafeAssistantPrompt{}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, "", err
	}
	return canonicalizeJSONObjectBytes(raw)
}

// ApplySafePreferencesPayload applies ONLY the allowlisted UX preferences and
// assistant personalization, leaving local paths, proxies, keys, concurrency,
// and approval gates untouched.
func ApplySafePreferencesPayload(ws *workspacesettings.Service, ap *assistantpersonalization.Service, payload SafePreferencesPayload) error {
	if payload.SchemaVersion != SafePreferencesSchemaVersion {
		return kernel.BadAuthRequest("云端偏好设置版本不兼容，请更新 BeefTV 后再试")
	}
	if ws != nil {
		w := payload.Workspace
		patch := workspacesettings.Patch{
			TaskCompletionSound:   &w.TaskCompletionSound,
			CanvasMinimap:         &w.CanvasMinimap,
			CanvasSnapToGrid:      &w.CanvasSnapToGrid,
			CanvasShowConnections: &w.CanvasShowConnections,
			CanvasAgentFollow:     &w.CanvasAgentFollow,
		}
		if strings.TrimSpace(w.Theme) != "" {
			t := strings.TrimSpace(w.Theme)
			patch.Theme = &t
		}
		if preset, ok := workspacesettings.NormalizeTaskCompletionSoundPreset(w.TaskCompletionSoundPreset); ok {
			patch.TaskCompletionSoundPreset = &preset
		}
		if vol, ok := workspacesettings.NormalizeTaskCompletionSoundVolume(w.TaskCompletionSoundVolume); ok {
			patch.TaskCompletionSoundVolume = &vol
		}
		if strings.TrimSpace(w.VideoDefaultAudio) != "" {
			va := strings.TrimSpace(w.VideoDefaultAudio)
			patch.VideoDefaultAudio = &va
		}
		if strings.TrimSpace(w.CanvasWheelBehavior) != "" {
			wb := strings.TrimSpace(w.CanvasWheelBehavior)
			patch.CanvasWheelBehavior = &wb
		}
		if _, err := ws.Update(patch); err != nil {
			return fmt.Errorf("应用云端工作区偏好失败: %w", err)
		}
	}
	if ap != nil {
		// Pre-validate AGENTS.md and EVERY prompt BEFORE mutating or deleting any local file,
		// so a malformed cloud payload can never leave local personalization half-wiped.
		if err := assistantpersonalization.ValidateInstructionsInput(payload.Assistant.Instructions); err != nil {
			return fmt.Errorf("云端助手说明校验失败: %w", err)
		}
		desiredNames := make(map[string]struct{}, len(payload.Assistant.Prompts))
		desiredPrompts := make([]SafeAssistantPrompt, 0, len(payload.Assistant.Prompts))
		for _, p := range payload.Assistant.Prompts {
			cleanName := strings.ToLower(strings.TrimSpace(p.Name))
			if cleanName == "" || strings.TrimSpace(p.Content) == "" {
				continue
			}
			if _, dup := desiredNames[cleanName]; dup {
				continue
			}
			validatedName, err := assistantpersonalization.ValidatePromptInput(cleanName, p.Description, p.Content)
			if err != nil {
				return fmt.Errorf("云端快捷指令 /%s 校验失败: %w", cleanName, err)
			}
			desiredNames[validatedName] = struct{}{}
			desiredPrompts = append(desiredPrompts, SafeAssistantPrompt{
				Name:        validatedName,
				Description: p.Description,
				Content:     p.Content,
			})
		}
		if len(desiredPrompts) > assistantpersonalization.MaxPromptTemplates {
			return kernel.BadAuthRequest(fmt.Sprintf("云端快捷指令数量超过上限（最多 %d 条）", assistantpersonalization.MaxPromptTemplates))
		}

		existing, err := ap.Get()
		if err != nil {
			return fmt.Errorf("读取本地快捷指令失败: %w", err)
		}
		if _, err := ap.SaveInstructions(payload.Assistant.Instructions); err != nil {
			return fmt.Errorf("应用云端助手说明失败: %w", err)
		}
		// Delete obsolete prompts BEFORE saving new ones so replacing prompts when
		// already at the 64-template limit never hits MaxPromptTemplates.
		for _, old := range existing.Prompts {
			key := strings.ToLower(strings.TrimSpace(old.Name))
			if _, keep := desiredNames[key]; !keep {
				if _, delErr := ap.DeletePrompt(old.Name); delErr != nil {
					return fmt.Errorf("清理旧快捷指令 /%s 失败: %w", old.Name, delErr)
				}
			}
		}
		for _, p := range desiredPrompts {
			if _, err := ap.SavePrompt(p.Name, p.Description, p.Content, true); err != nil {
				return fmt.Errorf("应用云端快捷指令 /%s 失败: %w", p.Name, err)
			}
		}
	}
	return nil
}

func (s *Service) loadLocalPrefsState(dataDir string) localPreferencesSyncState {
	if strings.TrimSpace(dataDir) == "" {
		return localPreferencesSyncState{}
	}
	body, err := os.ReadFile(filepath.Join(filepath.Clean(dataDir), preferencesSyncStateFileName))
	if err != nil {
		return localPreferencesSyncState{}
	}
	var st localPreferencesSyncState
	_ = json.Unmarshal(body, &st)
	return st
}

func (s *Service) saveLocalPrefsState(dataDir string, st localPreferencesSyncState) error {
	if strings.TrimSpace(dataDir) == "" {
		return nil
	}
	dir := filepath.Clean(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	encoded, err := json.Marshal(st)
	if err != nil {
		return err
	}
	target := filepath.Join(dir, preferencesSyncStateFileName)
	tmp, err := os.CreateTemp(dir, ".cloud-sync-prefs-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, target)
}

func classifyPreferencesSyncState(localHash string, remote RemotePreferencesResponse, state localPreferencesSyncState) string {
	if !remote.Exists {
		return SyncStateLocalOnly
	}
	if localHash == remote.ContentHash {
		return SyncStateSynced
	}
	if state.LastSyncedHash == "" {
		return SyncStateDiverged
	}
	localChanged := localHash != state.LastSyncedHash
	cloudChanged := remote.ContentHash != state.LastSyncedHash
	switch {
	case localChanged && !cloudChanged:
		return SyncStateAhead
	case !localChanged && cloudChanged:
		return SyncStateBehind
	default:
		return SyncStateDiverged
	}
}

func (s *Service) PreferencesStatus(ctx context.Context) (PreferencesSyncStatus, error) {
	dataDir, ws, ap := s.getPreferencesSources()
	payload, err := BuildSafePreferencesPayload(ws, ap)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	_, localHash, err := MarshalCanonicalSafePreferences(payload)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	localState := s.loadLocalPrefsState(dataDir)
	status := PreferencesSyncStatus{
		LocalHash:       localHash,
		HasInstructions: strings.TrimSpace(payload.Assistant.Instructions) != "",
		PromptCount:     len(payload.Assistant.Prompts),
	}

	cred, err := s.resolveCred()
	if err != nil {
		var appErr *kernel.AppError
		if errors.As(err, &appErr) && appErr.Reason == ReasonNotConnected {
			status.Connected = false
			status.SyncState = SyncStateLocalOnly
			return status, nil
		}
		return PreferencesSyncStatus{}, err
	}
	acctKey := preferencesAccountKey(cred)
	if localState.AccountKey != "" && localState.AccountKey != acctKey {
		localState = localPreferencesSyncState{}
	}
	status.Connected = true
	status.LastSyncedRevision = localState.LastSyncedRevision
	status.LastSyncedAt = localState.LastSyncedAt

	remote, err := s.client.GetPreferences(ctx, cred)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	status.CloudExists = remote.Exists
	status.CloudRevision = remote.Revision
	status.CloudHash = remote.ContentHash
	status.LastDeviceName = remote.LastDeviceName
	if !remote.UpdatedAt.IsZero() {
		t := remote.UpdatedAt.Time.UTC()
		status.CloudUpdatedAt = &t
	}
	status.SyncState = classifyPreferencesSyncState(localHash, remote, localState)
	return status, nil
}

func (s *Service) PushPreferences(ctx context.Context, force bool) (PreferencesSyncStatus, error) {
	cred, err := s.resolveCred()
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	dataDir, ws, ap := s.getPreferencesSources()
	payload, err := BuildSafePreferencesPayload(ws, ap)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	canonical, localHash, err := MarshalCanonicalSafePreferences(payload)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	acctKey := preferencesAccountKey(cred)
	localState := s.loadLocalPrefsState(dataDir)
	if localState.AccountKey != "" && localState.AccountKey != acctKey {
		localState = localPreferencesSyncState{}
	}
	saved, err := s.client.PutPreferences(ctx, cred, PutPreferencesRequest{
		BaseRevision: localState.LastSyncedRevision,
		Force:        force,
		Preferences:  canonical,
		DeviceName:   s.deviceName,
	})
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	now := time.Now().UTC()
	if !saved.UpdatedAt.IsZero() {
		now = saved.UpdatedAt.Time.UTC()
	}
	_ = s.saveLocalPrefsState(dataDir, localPreferencesSyncState{
		AccountKey:         acctKey,
		LastSyncedRevision: saved.Revision,
		LastSyncedHash:     saved.ContentHash,
		LastSyncedAt:       &now,
	})
	return PreferencesSyncStatus{
		Connected:          true,
		SyncState:          SyncStateSynced,
		LocalHash:          localHash,
		CloudExists:        true,
		CloudRevision:      saved.Revision,
		CloudHash:          saved.ContentHash,
		LastSyncedRevision: saved.Revision,
		LastSyncedAt:       &now,
		CloudUpdatedAt:     &now,
		LastDeviceName:     saved.LastDeviceName,
		HasInstructions:    strings.TrimSpace(payload.Assistant.Instructions) != "",
		PromptCount:        len(payload.Assistant.Prompts),
	}, nil
}

func (s *Service) PullPreferences(ctx context.Context) (PreferencesSyncStatus, error) {
	cred, err := s.resolveCred()
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	remote, err := s.client.GetPreferences(ctx, cred)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	if !remote.Exists || len(remote.Preferences) == 0 {
		return PreferencesSyncStatus{}, kernel.NewAppError(http.StatusNotFound, "云端暂无已保存的偏好设置，请先在原设备点击上传偏好")
	}
	var payload SafePreferencesPayload
	if err := json.Unmarshal(remote.Preferences, &payload); err != nil {
		return PreferencesSyncStatus{}, kernel.NewAppError(http.StatusBadGateway, "云端偏好设置格式无效")
	}
	dataDir, ws, ap := s.getPreferencesSources()
	if err := ApplySafePreferencesPayload(ws, ap, payload); err != nil {
		return PreferencesSyncStatus{}, err
	}
	afterPayload, err := BuildSafePreferencesPayload(ws, ap)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	_, afterHash, err := MarshalCanonicalSafePreferences(afterPayload)
	if err != nil {
		return PreferencesSyncStatus{}, err
	}
	now := time.Now().UTC()
	if !remote.UpdatedAt.IsZero() {
		now = remote.UpdatedAt.Time.UTC()
	}
	nextState := localPreferencesSyncState{
		AccountKey:         preferencesAccountKey(cred),
		LastSyncedRevision: remote.Revision,
		LastSyncedHash:     afterHash,
		LastSyncedAt:       &now,
	}
	_ = s.saveLocalPrefsState(dataDir, nextState)
	var cloudUpdated *time.Time
	if !remote.UpdatedAt.IsZero() {
		t := remote.UpdatedAt.Time.UTC()
		cloudUpdated = &t
	}
	return PreferencesSyncStatus{
		Connected:          true,
		SyncState:          classifyPreferencesSyncState(afterHash, remote, nextState),
		LocalHash:          afterHash,
		CloudExists:        true,
		CloudRevision:      remote.Revision,
		CloudHash:          remote.ContentHash,
		LastSyncedRevision: remote.Revision,
		LastSyncedAt:       &now,
		CloudUpdatedAt:     cloudUpdated,
		LastDeviceName:     remote.LastDeviceName,
		HasInstructions:    strings.TrimSpace(afterPayload.Assistant.Instructions) != "",
		PromptCount:        len(afterPayload.Assistant.Prompts),
	}, nil
}
