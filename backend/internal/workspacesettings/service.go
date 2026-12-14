package workspacesettings

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"infinite-canvas/backend/internal/transcription"
)

const (
	PreferencesFileName              = "workspace-preferences.json"
	DefaultTaskCompletionSoundVolume = 80
	DefaultTaskWorkerConcurrency     = 24
	MinTaskWorkerConcurrency         = 1
	MaxTaskWorkerConcurrency         = 100
	DefaultCloudSyncConcurrency      = 6
	MinCloudSyncConcurrency          = 1
	MaxCloudSyncConcurrency          = 12
	CloseWindowBehaviorTray          = "tray"
	CloseWindowBehaviorQuit          = "quit"
	maxAutoDownloadedKeyCache        = 1000
	subscriberChannelBufferCap       = 16
)

// Preferences holds all user-level workspace preferences persisted as a single
// source of truth in workspace-preferences.json under the workspace data dir.
type Preferences struct {
	Theme                     string `json:"theme"`
	TaskCompletionSound       bool   `json:"taskCompletionSound"`
	TaskCompletionSoundPreset string `json:"taskCompletionSoundPreset"`
	TaskCompletionSoundVolume int    `json:"taskCompletionSoundVolume"`
	TaskWorkerConcurrency     int    `json:"taskWorkerConcurrency"`
	CloudSyncConcurrency      int    `json:"cloudSyncConcurrency"`
	VideoDefaultAudio         string `json:"videoDefaultAudio"`
	AutoDownloadEnabled       bool   `json:"autoDownloadEnabled"`
	AutoDownloadCustomDir     string `json:"autoDownloadCustomDir,omitempty"`
	AutoDownloadUpdates       bool   `json:"autoDownloadUpdates"`
	CloseWindowBehavior       string `json:"closeWindowBehavior"`
	CanvasMinimap             bool   `json:"canvasMinimap"`
	CanvasSnapToGrid          bool   `json:"canvasSnapToGrid"`
	CanvasShowConnections     bool   `json:"canvasShowConnections"`
	CanvasWheelBehavior       string `json:"canvasWheelBehavior"`
	CanvasAgentFollow         bool   `json:"canvasAgentFollow"`
	CanvasMediaPerformance    string `json:"canvasMediaPerformance"`
	LocalWhisperBaseURL       string `json:"localWhisperBaseUrl,omitempty"`
}

// NormalizeTaskCompletionSoundPreset validates and normalizes a completion sound preset ID.
func NormalizeTaskCompletionSoundPreset(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "chime", "glass", "marimba", "chord", "bubble", "bell":
		return strings.ToLower(strings.TrimSpace(raw)), true
	default:
		return "", false
	}
}

// NormalizeTaskCompletionSoundVolume validates a completion sound volume percentage (0..100).
func NormalizeTaskCompletionSoundVolume(raw int) (int, bool) {
	if raw < 0 || raw > 100 {
		return 0, false
	}
	return raw, true
}

// NormalizeTaskWorkerConcurrency validates the local concurrent generation task limit (1..100).
func NormalizeTaskWorkerConcurrency(raw int) (int, bool) {
	if raw < MinTaskWorkerConcurrency || raw > MaxTaskWorkerConcurrency {
		return 0, false
	}
	return raw, true
}

// NormalizeCloudSyncConcurrency validates how many cloud-sync files may transfer at once (1..12).
func NormalizeCloudSyncConcurrency(raw int) (int, bool) {
	if raw < MinCloudSyncConcurrency || raw > MaxCloudSyncConcurrency {
		return 0, false
	}
	return raw, true
}

// NormalizeCloseWindowBehavior validates what happens when the user closes the desktop main window.
func NormalizeCloseWindowBehavior(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case CloseWindowBehaviorTray, CloseWindowBehaviorQuit:
		return strings.ToLower(strings.TrimSpace(raw)), true
	default:
		return "", false
	}
}

// DefaultPreferences returns the canonical default settings for a fresh workspace.
func DefaultPreferences() Preferences {
	return Preferences{
		Theme:                     "dark",
		TaskCompletionSound:       false,
		TaskCompletionSoundPreset: "chime",
		TaskCompletionSoundVolume: DefaultTaskCompletionSoundVolume,
		TaskWorkerConcurrency:     DefaultTaskWorkerConcurrency,
		CloudSyncConcurrency:      DefaultCloudSyncConcurrency,
		VideoDefaultAudio:         "model",
		AutoDownloadEnabled:       false,
		AutoDownloadCustomDir:     "",
		AutoDownloadUpdates:       true,
		CloseWindowBehavior:       CloseWindowBehaviorTray,
		CanvasMinimap:             false,
		CanvasSnapToGrid:          false,
		CanvasShowConnections:     true,
		CanvasWheelBehavior:       "auto",
		CanvasAgentFollow:         true,
		CanvasMediaPerformance:    "auto",
	}
}

// Patch describes a partial preference update. Nil fields remain unchanged.
type Patch struct {
	Theme                     *string `json:"theme,omitempty"`
	TaskCompletionSound       *bool   `json:"taskCompletionSound,omitempty"`
	TaskCompletionSoundPreset *string `json:"taskCompletionSoundPreset,omitempty"`
	TaskCompletionSoundVolume *int    `json:"taskCompletionSoundVolume,omitempty"`
	TaskWorkerConcurrency     *int    `json:"taskWorkerConcurrency,omitempty"`
	CloudSyncConcurrency      *int    `json:"cloudSyncConcurrency,omitempty"`
	VideoDefaultAudio         *string `json:"videoDefaultAudio,omitempty"`
	AutoDownloadEnabled       *bool   `json:"autoDownloadEnabled,omitempty"`
	AutoDownloadCustomDir     *string `json:"autoDownloadCustomDir,omitempty"`
	AutoDownloadUpdates       *bool   `json:"autoDownloadUpdates,omitempty"`
	CloseWindowBehavior       *string `json:"closeWindowBehavior,omitempty"`
	CanvasMinimap             *bool   `json:"canvasMinimap,omitempty"`
	CanvasSnapToGrid          *bool   `json:"canvasSnapToGrid,omitempty"`
	CanvasShowConnections     *bool   `json:"canvasShowConnections,omitempty"`
	CanvasWheelBehavior       *string `json:"canvasWheelBehavior,omitempty"`
	CanvasAgentFollow         *bool   `json:"canvasAgentFollow,omitempty"`
	CanvasMediaPerformance    *string `json:"canvasMediaPerformance,omitempty"`
	LocalWhisperBaseURL       *string `json:"localWhisperBaseUrl,omitempty"`
}

type storedPreferencesEnvelope struct {
	Revision    int64       `json:"revision"`
	Preferences Preferences `json:"preferences"`
}

// Snapshot is the read model returned to HTTP clients, SSE subscribers, and Agent tools.
type Snapshot struct {
	Revision     int64            `json:"revision"`
	Preferences  Preferences      `json:"preferences"`
	AutoDownload AutoDownloadInfo `json:"autoDownload"`
}

// Event is pushed to subscribed UI listeners when preferences change or a
// background auto-download fails.
type Event struct {
	Kind              string    `json:"kind"` // "settings.updated" | "auto_download.error" | "beeftv.connection_changed"
	Snapshot          *Snapshot `json:"snapshot,omitempty"`
	AutoDownloadError string    `json:"autoDownloadError,omitempty"`
}

// Service owns atomic persistence, validation, and change notifications for
// workspace preferences.
type Service struct {
	mu               sync.Mutex
	dataDir          string
	downloadsDirFn   func() string
	loaded           bool
	revision         int64
	prefs            Preferences
	subscribers      map[chan Event]struct{}
	autoDownloaded   map[string]struct{}
	autoDownloadList []string
}

func NewService(dataDir string) *Service {
	return &Service{
		dataDir:        strings.TrimSpace(dataDir),
		downloadsDirFn: PlatformDownloadsDir,
		prefs:          DefaultPreferences(),
		subscribers:    make(map[chan Event]struct{}),
		autoDownloaded: make(map[string]struct{}),
	}
}

func (s *Service) DataDir() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dataDir
}

// SetDownloadsDirResolver overrides the system Downloads folder lookup (used in tests).
func (s *Service) SetDownloadsDirResolver(fn func() string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if fn == nil {
		s.downloadsDirFn = PlatformDownloadsDir
	} else {
		s.downloadsDirFn = fn
	}
	s.mu.Unlock()
}

func (s *Service) baseDownloadsDirLocked() string {
	if s.downloadsDirFn != nil {
		return strings.TrimSpace(s.downloadsDirFn())
	}
	return strings.TrimSpace(PlatformDownloadsDir())
}

func (s *Service) filePathLocked() (string, error) {
	if s.dataDir == "" {
		return "", errors.New("工作区数据目录未就绪")
	}
	return filepath.Join(filepath.Clean(s.dataDir), PreferencesFileName), nil
}

// ErrValidation identifies user-input validation errors so HTTP handlers can
// map them to 400 while persistence/IO errors map to 500.
var ErrValidation = errors.New("invalid workspace settings")

type validationError struct {
	msg string
}

func (e validationError) Error() string { return e.msg }
func (e validationError) Unwrap() error { return ErrValidation }

func validationErr(msg string) error {
	return validationError{msg: msg}
}

func (s *Service) ensureLoadedLocked() error {
	if s.loaded {
		return nil
	}
	path, err := s.filePathLocked()
	if err != nil {
		return err
	}
	prefs := DefaultPreferences()
	var rev int64
	body, readErr := os.ReadFile(path)
	if readErr == nil {
		// Pre-seed defaults so legacy preference files missing newer numeric/bool keys
		// (e.g. taskCompletionSoundVolume) inherit canonical defaults while explicit 0 values persist.
		env := storedPreferencesEnvelope{
			Preferences: DefaultPreferences(),
		}
		if unmarshalErr := json.Unmarshal(body, &env); unmarshalErr != nil {
			return fmt.Errorf("工作区偏好配置文件已损坏: %w", unmarshalErr)
		}
		prefs = normalizePreferences(env.Preferences)
		rev = env.Revision
	} else if errors.Is(readErr, os.ErrNotExist) {
		// One-time legacy migration from auto-download.json into workspace-preferences.json.
		// Once migrated, remove the legacy file so a cleared directory can never be resurrected.
		if legacyDir, legacyErr := ReadLegacyAutoDownloadCustomDir(s.dataDir); legacyErr == nil && legacyDir != "" {
			prefs.AutoDownloadCustomDir = legacyDir
			if persistErr := s.persistLocked(prefs, rev); persistErr == nil {
				_ = os.Remove(filepath.Join(filepath.Clean(s.dataDir), AutoDownloadConfigFileName))
			}
		}
	} else {
		return fmt.Errorf("无法读取工作区偏好配置: %w", readErr)
	}
	s.prefs = prefs
	s.revision = rev
	s.loaded = true
	return nil
}

// SetAutoDownloadDirectory validates, atomically persists, and broadcasts a new
// custom auto-download directory (or resets to default when customDir is empty).
func (s *Service) SetAutoDownloadDirectory(customDir string) (Snapshot, error) {
	if s == nil {
		return Snapshot{}, errors.New("工作区偏好服务未初始化")
	}
	trimmed := strings.TrimSpace(customDir)
	return s.Update(Patch{AutoDownloadCustomDir: &trimmed})
}

// ValidatePatch validates a preference patch without mutating state or disk.
func (s *Service) ValidatePatch(patch Patch) error {
	if s == nil {
		return errors.New("工作区偏好服务未初始化")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return err
	}
	_, err := applyPatch(s.prefs, patch, s.dataDir)
	return err
}

func (s *Service) snapshotLocked() Snapshot {
	info := InspectAutoDownload(s.dataDir, s.baseDownloadsDirLocked(), s.prefs.AutoDownloadCustomDir)
	return Snapshot{
		Revision:     s.revision,
		Preferences:  s.prefs,
		AutoDownload: info,
	}
}

// Get returns the current persisted preferences and auto-download status.
func (s *Service) Get() (Snapshot, error) {
	if s == nil {
		return Snapshot{}, errors.New("工作区偏好服务未初始化")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return Snapshot{}, err
	}
	return s.snapshotLocked(), nil
}

// Update validates and atomically persists a partial preference update, then
// broadcasts the updated snapshot to active subscribers.
func (s *Service) Update(patch Patch) (Snapshot, error) {
	if s == nil {
		return Snapshot{}, errors.New("工作区偏好服务未初始化")
	}
	s.mu.Lock()
	if err := s.ensureLoadedLocked(); err != nil {
		s.mu.Unlock()
		return Snapshot{}, err
	}
	next, err := applyPatch(s.prefs, patch, s.dataDir)
	if err != nil {
		s.mu.Unlock()
		return Snapshot{}, err
	}
	nextRev := s.revision + 1
	if err := s.persistLocked(next, nextRev); err != nil {
		s.mu.Unlock()
		return Snapshot{}, err
	}
	// Clean up any leftover legacy auto-download.json once workspace-preferences.json is written.
	if patch.AutoDownloadCustomDir != nil && s.dataDir != "" {
		_ = os.Remove(filepath.Join(filepath.Clean(s.dataDir), AutoDownloadConfigFileName))
	}
	s.prefs = next
	s.revision = nextRev
	snap := s.snapshotLocked()
	subs := s.copySubscribersLocked()
	s.mu.Unlock()

	broadcastEvent(subs, Event{Kind: "settings.updated", Snapshot: &snap})
	return snap, nil
}

// NotifyExternalChange notifies subscribers after a non-preference backend setting
// (e.g. network proxy, canvas limit, default models, desktop dialog directory) changed.
func (s *Service) NotifyExternalChange() {
	if s == nil {
		return
	}
	s.mu.Lock()
	if err := s.ensureLoadedLocked(); err != nil {
		s.mu.Unlock()
		return
	}
	s.revision++
	snap := s.snapshotLocked()
	subs := s.copySubscribersLocked()
	s.mu.Unlock()
	broadcastEvent(subs, Event{Kind: "settings.updated", Snapshot: &snap})
}

// PublishAutoDownloadError sends a non-blocking warning event when background
// auto-download cannot write to the configured folder.
func (s *Service) PublishAutoDownloadError(message string) {
	msg := strings.TrimSpace(message)
	if s == nil || msg == "" {
		return
	}
	s.mu.Lock()
	subs := s.copySubscribersLocked()
	s.mu.Unlock()
	broadcastEvent(subs, Event{Kind: "auto_download.error", AutoDownloadError: msg})
}

// AutoDownloadEnabled reports whether background auto-download is currently enabled.
func (s *Service) AutoDownloadEnabled() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return false
	}
	return s.prefs.AutoDownloadEnabled
}

// LocalWhisperBaseURL returns the validated persisted local whisper.cpp base URL, if set.
func (s *Service) LocalWhisperBaseURL() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return ""
	}
	return s.prefs.LocalWhisperBaseURL
}

// TaskWorkerConcurrency returns the validated persisted local concurrent task limit.
func (s *Service) TaskWorkerConcurrency() int {
	if s == nil {
		return DefaultTaskWorkerConcurrency
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return DefaultTaskWorkerConcurrency
	}
	if val, ok := NormalizeTaskWorkerConcurrency(s.prefs.TaskWorkerConcurrency); ok {
		return val
	}
	return DefaultTaskWorkerConcurrency
}

// CloudSyncConcurrency returns the validated persisted cloud-sync transfer concurrency.
func (s *Service) CloudSyncConcurrency() int {
	if s == nil {
		return DefaultCloudSyncConcurrency
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return DefaultCloudSyncConcurrency
	}
	if val, ok := NormalizeCloudSyncConcurrency(s.prefs.CloudSyncConcurrency); ok {
		return val
	}
	return DefaultCloudSyncConcurrency
}

// CloseWindowBehavior returns the persisted desktop close-button preference ("tray" or "quit").
func (s *Service) CloseWindowBehavior() string {
	if s == nil {
		return CloseWindowBehaviorTray
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return CloseWindowBehaviorTray
	}
	if val, ok := NormalizeCloseWindowBehavior(s.prefs.CloseWindowBehavior); ok {
		return val
	}
	return CloseWindowBehaviorTray
}

// EnsureAutoDownloadRoot returns the validated root folder for auto-downloads.
func (s *Service) EnsureAutoDownloadRoot() (string, error) {
	if s == nil {
		return "", errors.New("工作区偏好服务未初始化")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoadedLocked(); err != nil {
		return "", err
	}
	return EnsureAutoDownloadRootDirectory(s.dataDir, s.baseDownloadsDirLocked(), s.prefs.AutoDownloadCustomDir)
}

// ClaimAutoDownload marks a task output key as in-progress/saved so concurrent
// notifications never write duplicate files for the same task output.
func (s *Service) ClaimAutoDownload(key string) bool {
	clean := strings.TrimSpace(key)
	if s == nil || clean == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.autoDownloaded[clean]; exists {
		return false
	}
	s.autoDownloaded[clean] = struct{}{}
	s.autoDownloadList = append(s.autoDownloadList, clean)
	for len(s.autoDownloadList) > maxAutoDownloadedKeyCache {
		oldest := s.autoDownloadList[0]
		s.autoDownloadList = s.autoDownloadList[1:]
		delete(s.autoDownloaded, oldest)
	}
	return true
}

// ReleaseAutoDownload rolls back a claimed key when writing failed so a retry can succeed.
func (s *Service) ReleaseAutoDownload(key string) {
	clean := strings.TrimSpace(key)
	if s == nil || clean == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.autoDownloaded[clean]; !exists {
		return
	}
	delete(s.autoDownloaded, clean)
	for i, existing := range s.autoDownloadList {
		if existing == clean {
			s.autoDownloadList = append(s.autoDownloadList[:i], s.autoDownloadList[i+1:]...)
			break
		}
	}
}

// PublishConnectionChanged notifies subscribed UI clients that the BeefTV
// connection or active workspace space changed (e.g. via assistant or MCP).
func (s *Service) PublishConnectionChanged() {
	if s == nil {
		return
	}
	s.mu.Lock()
	subs := s.copySubscribersLocked()
	s.mu.Unlock()
	broadcastEvent(subs, Event{Kind: "beeftv.connection_changed"})
}

// Subscribe registers an SSE listener for preference updates and returns an unsubscribe func.
func (s *Service) Subscribe() (<-chan Event, func()) {
	ch := make(chan Event, subscriberChannelBufferCap)
	if s == nil {
		close(ch)
		return ch, func() {}
	}
	s.mu.Lock()
	s.subscribers[ch] = struct{}{}
	s.mu.Unlock()
	var once sync.Once
	return ch, func() {
		once.Do(func() {
			s.mu.Lock()
			delete(s.subscribers, ch)
			s.mu.Unlock()
		})
	}
}

func (s *Service) copySubscribersLocked() []chan Event {
	out := make([]chan Event, 0, len(s.subscribers))
	for ch := range s.subscribers {
		out = append(out, ch)
	}
	return out
}

func broadcastEvent(subs []chan Event, ev Event) {
	for _, ch := range subs {
		select {
		case ch <- ev:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- ev:
			default:
			}
		}
	}
}

func (s *Service) persistLocked(prefs Preferences, revision int64) error {
	path, err := s.filePathLocked()
	if err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(storedPreferencesEnvelope{
		Revision:    revision,
		Preferences: prefs,
	}, "", "  ")
	if err != nil {
		return errors.New("无法编码工作区偏好设置")
	}
	encoded = append(encoded, '\n')
	if err := writeAtomicJSONFile(path, ".workspace-preferences-*", encoded); err != nil {
		return fmt.Errorf("无法保存工作区偏好设置: %w", err)
	}
	return nil
}

func normalizePreferences(in Preferences) Preferences {
	out := DefaultPreferences()
	switch strings.ToLower(strings.TrimSpace(in.Theme)) {
	case "light", "dark", "system":
		out.Theme = strings.ToLower(strings.TrimSpace(in.Theme))
	}
	out.TaskCompletionSound = in.TaskCompletionSound
	if preset, ok := NormalizeTaskCompletionSoundPreset(in.TaskCompletionSoundPreset); ok {
		out.TaskCompletionSoundPreset = preset
	}
	if vol, ok := NormalizeTaskCompletionSoundVolume(in.TaskCompletionSoundVolume); ok {
		out.TaskCompletionSoundVolume = vol
	}
	if concurrency, ok := NormalizeTaskWorkerConcurrency(in.TaskWorkerConcurrency); ok {
		out.TaskWorkerConcurrency = concurrency
	}
	if concurrency, ok := NormalizeCloudSyncConcurrency(in.CloudSyncConcurrency); ok {
		out.CloudSyncConcurrency = concurrency
	}
	switch strings.ToLower(strings.TrimSpace(in.VideoDefaultAudio)) {
	case "model", "on", "off":
		out.VideoDefaultAudio = strings.ToLower(strings.TrimSpace(in.VideoDefaultAudio))
	}
	out.AutoDownloadEnabled = in.AutoDownloadEnabled
	out.AutoDownloadCustomDir = strings.TrimSpace(in.AutoDownloadCustomDir)
	out.AutoDownloadUpdates = in.AutoDownloadUpdates
	if behavior, ok := NormalizeCloseWindowBehavior(in.CloseWindowBehavior); ok {
		out.CloseWindowBehavior = behavior
	}
	out.CanvasMinimap = in.CanvasMinimap
	out.CanvasSnapToGrid = in.CanvasSnapToGrid
	out.CanvasShowConnections = in.CanvasShowConnections
	switch strings.ToLower(strings.TrimSpace(in.CanvasWheelBehavior)) {
	case "auto", "zoom", "pan":
		out.CanvasWheelBehavior = strings.ToLower(strings.TrimSpace(in.CanvasWheelBehavior))
	}
	out.CanvasAgentFollow = in.CanvasAgentFollow
	switch strings.ToLower(strings.TrimSpace(in.CanvasMediaPerformance)) {
	case "auto", "quality", "performance":
		out.CanvasMediaPerformance = strings.ToLower(strings.TrimSpace(in.CanvasMediaPerformance))
	}
	if normalized, err := transcription.ValidateLocalWhisperBaseURL(in.LocalWhisperBaseURL); err == nil {
		out.LocalWhisperBaseURL = normalized
	}
	return out
}

func applyPatch(current Preferences, patch Patch, dataDir string) (Preferences, error) {
	next := current
	if patch.Theme != nil {
		val := strings.ToLower(strings.TrimSpace(*patch.Theme))
		if val != "light" && val != "dark" && val != "system" {
			return current, validationErr("外观模式只支持 light、dark 或 system")
		}
		next.Theme = val
	}
	if patch.TaskCompletionSound != nil {
		next.TaskCompletionSound = *patch.TaskCompletionSound
	}
	if patch.TaskCompletionSoundPreset != nil {
		preset, ok := NormalizeTaskCompletionSoundPreset(*patch.TaskCompletionSoundPreset)
		if !ok {
			return current, validationErr("任务完成提示音样式只支持 chime、glass、marimba、chord、bubble 或 bell")
		}
		next.TaskCompletionSoundPreset = preset
	}
	if patch.TaskCompletionSoundVolume != nil {
		vol, ok := NormalizeTaskCompletionSoundVolume(*patch.TaskCompletionSoundVolume)
		if !ok {
			return current, validationErr("任务完成提示音音量只支持 0 到 100 的整数")
		}
		next.TaskCompletionSoundVolume = vol
	}
	if patch.TaskWorkerConcurrency != nil {
		concurrency, ok := NormalizeTaskWorkerConcurrency(*patch.TaskWorkerConcurrency)
		if !ok {
			return current, validationErr("同时生成任务数只支持 1 到 100 的整数")
		}
		next.TaskWorkerConcurrency = concurrency
	}
	if patch.CloudSyncConcurrency != nil {
		concurrency, ok := NormalizeCloudSyncConcurrency(*patch.CloudSyncConcurrency)
		if !ok {
			return current, validationErr("云同步并发数只支持 1 到 12 的整数")
		}
		next.CloudSyncConcurrency = concurrency
	}
	if patch.VideoDefaultAudio != nil {
		val := strings.ToLower(strings.TrimSpace(*patch.VideoDefaultAudio))
		if val != "model" && val != "on" && val != "off" {
			return current, validationErr("视频默认声音只支持 model（跟随模型）、on（始终开启）或 off（始终关闭）")
		}
		next.VideoDefaultAudio = val
	}
	if patch.AutoDownloadEnabled != nil {
		next.AutoDownloadEnabled = *patch.AutoDownloadEnabled
	}
	if patch.AutoDownloadCustomDir != nil {
		raw := strings.TrimSpace(*patch.AutoDownloadCustomDir)
		if raw == "" {
			next.AutoDownloadCustomDir = ""
		} else {
			validated, err := ValidateAutoDownloadCustomDirectory(dataDir, raw)
			if err != nil {
				return current, err
			}
			next.AutoDownloadCustomDir = validated
		}
	}
	if patch.AutoDownloadUpdates != nil {
		next.AutoDownloadUpdates = *patch.AutoDownloadUpdates
	}
	if patch.CloseWindowBehavior != nil {
		val, ok := NormalizeCloseWindowBehavior(*patch.CloseWindowBehavior)
		if !ok {
			return current, validationErr("关闭窗口行为只支持 tray（最小化到后台/托盘）或 quit（直接退出）")
		}
		next.CloseWindowBehavior = val
	}
	if patch.CanvasMinimap != nil {
		next.CanvasMinimap = *patch.CanvasMinimap
	}
	if patch.CanvasSnapToGrid != nil {
		next.CanvasSnapToGrid = *patch.CanvasSnapToGrid
	}
	if patch.CanvasShowConnections != nil {
		next.CanvasShowConnections = *patch.CanvasShowConnections
	}
	if patch.CanvasWheelBehavior != nil {
		val := strings.ToLower(strings.TrimSpace(*patch.CanvasWheelBehavior))
		if val != "auto" && val != "zoom" && val != "pan" {
			return current, validationErr("画布滚轮行为只支持 auto、zoom 或 pan")
		}
		next.CanvasWheelBehavior = val
	}
	if patch.CanvasAgentFollow != nil {
		next.CanvasAgentFollow = *patch.CanvasAgentFollow
	}
	if patch.CanvasMediaPerformance != nil {
		val := strings.ToLower(strings.TrimSpace(*patch.CanvasMediaPerformance))
		if val != "auto" && val != "quality" && val != "performance" {
			return current, validationErr("画布媒体性能模式只支持 auto、quality 或 performance")
		}
		next.CanvasMediaPerformance = val
	}
	if patch.LocalWhisperBaseURL != nil {
		validated, err := transcription.ValidateLocalWhisperBaseURL(*patch.LocalWhisperBaseURL)
		if err != nil {
			return current, validationErr(err.Error())
		}
		next.LocalWhisperBaseURL = validated
	}
	return next, nil
}
