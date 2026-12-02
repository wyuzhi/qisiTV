package main

import (
	"context"
	"errors"
	"os"
	"runtime"
	"strings"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"infinite-canvas/backend/internal/bootstrap"
)

type ImportedLocalModelResult struct {
	Cancelled  bool   `json:"cancelled"`
	ResourceID string `json:"resourceId,omitempty"`
	FileName   string `json:"fileName,omitempty"`
	MimeType   string `json:"mimeType,omitempty"`
	Size       int64  `json:"size,omitempty"`
	PublicURL  string `json:"publicUrl,omitempty"`
}

// ImportLocalModel opens a native OS file picker for .glb/.gltf models and
// ingests the chosen file directly into the local Go resource store. Using the
// host dialog avoids WebView <input type="file"> modal loops while Three.js
// WebGL is active and guarantees closing/cancelling returns Cancelled=true.
func (a *DesktopApp) ImportLocalModel() (ImportedLocalModelResult, error) {
	ctx, err := a.dialogContext()
	if err != nil {
		return ImportedLocalModelResult{}, err
	}
	if !a.modelImportMu.TryLock() {
		return ImportedLocalModelResult{Cancelled: true}, nil
	}
	defer a.modelImportMu.Unlock()

	chosenPath, err := a.promptOpenModelPath(ctx)
	if err != nil {
		return ImportedLocalModelResult{}, err
	}
	trimmedPath := strings.TrimSpace(chosenPath)
	if trimmedPath == "" {
		return ImportedLocalModelResult{Cancelled: true}, nil
	}
	if err := ctx.Err(); err != nil {
		return ImportedLocalModelResult{}, errors.New("应用已关闭，无法导入 3D 模型")
	}
	imported, err := a.importLocalModel(trimmedPath)
	if err != nil {
		return ImportedLocalModelResult{}, err
	}
	return ImportedLocalModelResult{
		Cancelled:  false,
		ResourceID: imported.ResourceID,
		FileName:   imported.FileName,
		MimeType:   imported.MimeType,
		Size:       imported.Size,
		PublicURL:  imported.PublicURL,
	}, nil
}

func (a *DesktopApp) promptOpenModelPath(ctx context.Context) (string, error) {
	a.mu.RLock()
	choose := a.chooseOpenModelPath
	a.mu.RUnlock()
	if choose != nil {
		return choose(ctx)
	}
	return wailsruntime.OpenFileDialog(ctx, modelOpenDialogOptions(a.defaultModelImportDir(), runtime.GOOS))
}

func (a *DesktopApp) importLocalModel(sourcePath string) (bootstrap.ImportedLocalModel, error) {
	a.mu.RLock()
	importFn := a.importLocalModelFn
	a.mu.RUnlock()
	if importFn != nil {
		return importFn(sourcePath)
	}
	rt := a.runtime()
	if rt == nil {
		return bootstrap.ImportedLocalModel{}, errors.New("本地后端尚未就绪")
	}
	return rt.ImportLocalModelFile(sourcePath)
}

func (a *DesktopApp) defaultModelImportDir() string {
	a.mu.RLock()
	downloadsDir := strings.TrimSpace(a.downloadsDir)
	resolveDir := a.resolveDownloadsDir
	a.mu.RUnlock()
	candidates := []string{downloadsDir}
	if resolveDir != nil {
		candidates = append(candidates, strings.TrimSpace(resolveDir()))
	} else {
		candidates = append(candidates, strings.TrimSpace(platformDownloadsDir()))
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, strings.TrimSpace(home))
	}
	for _, dir := range candidates {
		if dir == "" {
			continue
		}
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return dir
		}
	}
	return ""
}

func modelOpenDialogOptions(defaultDir, platform string) wailsruntime.OpenDialogOptions {
	options := wailsruntime.OpenDialogOptions{
		Title: "选择 3D 模型文件",
	}
	if dir := strings.TrimSpace(defaultDir); dir != "" {
		options.DefaultDirectory = dir
	}
	if platform == "windows" || platform == "darwin" || platform == "linux" {
		options.Filters = []wailsruntime.FileFilter{{
			DisplayName: "3D 模型 (*.glb;*.gltf)",
			Pattern:     "*.glb;*.gltf",
		}}
	}
	return options
}
