package bootstrap

import (
	"encoding/json"
	"fmt"
	"log"
	"mime"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
	localtask "infinite-canvas/backend/internal/task"
	"infinite-canvas/backend/internal/workspacesettings"
)

const autoDownloadRetryDelay = 1 * time.Second

type autoDownloadWorker struct {
	repo     *repository.Repository
	settings *workspacesettings.Service
	copyFn   func(resourceID, destPath string) error
	mu       sync.Mutex
	pending  []string
	queued   map[string]struct{}
	closed   bool
	wakeCh   chan struct{}
	stopCh   chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup
}

func newAutoDownloadWorker(
	repo *repository.Repository,
	settings *workspacesettings.Service,
	copyFn func(resourceID, destPath string) error,
) *autoDownloadWorker {
	w := &autoDownloadWorker{
		repo:     repo,
		settings: settings,
		copyFn:   copyFn,
		queued:   make(map[string]struct{}),
		wakeCh:   make(chan struct{}, 1),
		stopCh:   make(chan struct{}),
	}
	w.wg.Add(1)
	go w.run()
	return w
}

func (w *autoDownloadWorker) NotifyTaskChanged(taskID string) {
	if w == nil || w.settings == nil || !w.settings.AutoDownloadEnabled() {
		return
	}
	id := strings.TrimSpace(taskID)
	if id == "" {
		return
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	if _, exists := w.queued[id]; exists {
		w.mu.Unlock()
		return
	}
	w.queued[id] = struct{}{}
	w.pending = append(w.pending, id)
	w.mu.Unlock()
	select {
	case w.wakeCh <- struct{}{}:
	default:
	}
}

func (w *autoDownloadWorker) dequeue() (string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.pending) == 0 {
		return "", false
	}
	id := w.pending[0]
	w.pending = w.pending[1:]
	delete(w.queued, id)
	return id, true
}

func (w *autoDownloadWorker) Close() {
	if w == nil {
		return
	}
	w.stopOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		w.mu.Unlock()
		close(w.stopCh)
	})
	w.wg.Wait()
}

func (w *autoDownloadWorker) run() {
	defer w.wg.Done()
	for {
		for {
			select {
			case <-w.stopCh:
				return
			default:
			}
			taskID, ok := w.dequeue()
			if !ok {
				break
			}
			w.processTask(taskID, true)
		}
		select {
		case <-w.stopCh:
			return
		case <-w.wakeCh:
		}
	}
}

func (w *autoDownloadWorker) processTask(taskID string, allowRetry bool) {
	if w.repo == nil || w.settings == nil || w.copyFn == nil || !w.settings.AutoDownloadEnabled() {
		return
	}
	task, err := w.repo.Task(taskID)
	if err != nil || task == nil || task.Status != model.TaskStatusSucceeded {
		return
	}
	results, err := w.repo.GenerationOutputResults(task.ID)
	if err != nil || len(results) == 0 {
		return
	}
	outputs, err := localtask.DecodeOutputResults(results)
	if err != nil || len(outputs) == 0 {
		return
	}

	projectName := ""
	var canvasDoc map[string]any
	if strings.TrimSpace(task.ProjectID) != "" {
		if project, projErr := w.repo.CanvasProjectForUser(task.UserID, task.ProjectID); projErr == nil && project != nil {
			projectName = strings.TrimSpace(project.Title)
			if strings.TrimSpace(project.PayloadJSON) != "" {
				_ = json.Unmarshal([]byte(project.PayloadJSON), &canvasDoc)
			}
		}
	}
	if projectName == "" {
		projectName = workspacesettings.FallbackAutoDownloadProjectDir
	}

	rootDir := ""
	var failedErr error
	for _, output := range outputs {
		mediaType := strings.ToLower(strings.TrimSpace(output.MediaType))
		if mediaType != "image" && mediaType != "video" && mediaType != "audio" {
			continue
		}
		resourceID := strings.TrimSpace(output.ResourceID)
		if resourceID == "" {
			continue
		}
		claimKey := task.ID
		if output.OutputIndex > 0 {
			claimKey = task.ID + ":" + strconv.Itoa(output.OutputIndex)
		}
		if !w.settings.ClaimAutoDownload(claimKey) {
			continue
		}
		if rootDir == "" {
			ensured, rootErr := w.settings.EnsureAutoDownloadRoot()
			if rootErr != nil {
				w.settings.ReleaseAutoDownload(claimKey)
				failedErr = rootErr
				break
			}
			rootDir = ensured
		}
		resource, resErr := w.repo.ResourceForUser(task.UserID, resourceID)
		if resErr != nil || resource == nil {
			w.settings.ReleaseAutoDownload(claimKey)
			continue
		}
		title := resolveAutoDownloadNodeTitle(canvasDoc, output)
		fileName := buildBackendAutoDownloadFileName(title, task.ID, mediaType, resource.MimeType, resource.ObjectKey)
		if _, saveErr := workspacesettings.SaveAutoDownloadedFile(
			rootDir,
			projectName,
			fileName,
			workspacesettings.DefaultMaxBatchCollisionTries,
			func(dest string) error {
				return w.copyFn(resourceID, dest)
			},
		); saveErr != nil {
			w.settings.ReleaseAutoDownload(claimKey)
			log.Printf("backend_auto_download_failed task=%s output=%d err=%v", task.ID, output.OutputIndex, saveErr)
			failedErr = saveErr
		}
	}
	if failedErr != nil {
		if allowRetry {
			select {
			case <-w.stopCh:
				return
			case <-time.After(autoDownloadRetryDelay):
			}
			w.processTask(taskID, false)
			return
		}
		w.settings.PublishAutoDownloadError(failedErr.Error())
	}
}

func resolveAutoDownloadNodeTitle(canvasDoc map[string]any, output localtask.CanonicalOutput) string {
	if canvasDoc == nil || output.TargetBinding == nil || strings.TrimSpace(output.TargetBinding.NodeID) == "" {
		return ""
	}
	targetID := strings.TrimSpace(output.TargetBinding.NodeID)
	nodes, _ := canvasDoc["nodes"].([]any)
	for _, raw := range nodes {
		node, _ := raw.(map[string]any)
		if node == nil {
			continue
		}
		if id, _ := node["id"].(string); strings.TrimSpace(id) == targetID {
			if title, _ := node["title"].(string); strings.TrimSpace(title) != "" {
				return strings.TrimSpace(title)
			}
		}
	}
	return ""
}

func buildBackendAutoDownloadFileName(title, taskID, mediaType, mimeType, originalFileName string) string {
	fallbackTitle := "生成图片"
	defaultExt := "png"
	switch mediaType {
	case "video":
		fallbackTitle = "生成视频"
		defaultExt = "mp4"
	case "audio":
		fallbackTitle = "生成音频"
		defaultExt = "mp3"
	}
	baseTitle := strings.TrimSpace(title)
	if baseTitle == "" {
		baseTitle = fallbackTitle
	}
	baseTitle = workspacesettings.SanitizeSaveFileNameWithFallbackStem(baseTitle, fallbackTitle)
	if ext := filepath.Ext(baseTitle); len(ext) > 1 && len(ext) <= 9 {
		baseTitle = strings.TrimSuffix(baseTitle, ext)
	}
	ext := inferAutoDownloadExtension(mimeType, originalFileName, defaultExt)
	shortID := shortAutoDownloadTaskID(taskID)
	stem := baseTitle
	if shortID != "" {
		stem = fmt.Sprintf("%s_%s", baseTitle, shortID)
	}
	return workspacesettings.SanitizeSaveFileNameWithFallbackStem(stem+"."+ext, fallbackTitle+"."+ext)
}

func shortAutoDownloadTaskID(taskID string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(taskID) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	cleaned := b.String()
	if len(cleaned) > 8 {
		return cleaned[len(cleaned)-8:]
	}
	return cleaned
}

func inferAutoDownloadExtension(mimeType, fileName, fallback string) string {
	normalizedMime := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch normalizedMime {
	case "video/mp4":
		return "mp4"
	case "video/webm":
		return "webm"
	case "video/quicktime":
		return "mov"
	case "image/png":
		return "png"
	case "image/jpeg", "image/jpg":
		return "jpg"
	case "image/webp":
		return "webp"
	case "image/gif":
		return "gif"
	case "audio/mpeg", "audio/mp3":
		return "mp3"
	case "audio/wav", "audio/x-wav":
		return "wav"
	case "audio/ogg":
		return "ogg"
	case "audio/aac":
		return "aac"
	case "audio/flac":
		return "flac"
	}
	if normalizedMime != "" {
		if exts, err := mime.ExtensionsByType(normalizedMime); err == nil && len(exts) > 0 {
			ext := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(exts[0])), ".")
			if ext != "" && len(ext) <= 8 {
				return ext
			}
		}
	}
	if ext := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(filepath.Ext(fileName))), "."); ext != "" && len(ext) <= 8 {
		return ext
	}
	return fallback
}
