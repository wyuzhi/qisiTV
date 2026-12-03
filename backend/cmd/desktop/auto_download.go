package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"infinite-canvas/backend/internal/workspacesettings"
)

const (
	autoDownloadConfigFileName    = workspacesettings.AutoDownloadConfigFileName
	defaultAutoDownloadSubdirName = workspacesettings.DefaultAutoDownloadSubdirName
)

type autoDownloadStoredConfig struct {
	CustomDirectory string `json:"customDirectory,omitempty"`
}

type AutoDownloadSettings struct {
	Directory        string `json:"directory"`
	DefaultDirectory string `json:"defaultDirectory"`
	CustomDirectory  string `json:"customDirectory,omitempty"`
	Available        bool   `json:"available"`
	Cancelled        bool   `json:"cancelled,omitempty"`
}

type AutoDownloadSaveResult struct {
	SavedPath string `json:"savedPath"`
	Directory string `json:"directory"`
}

func (a *DesktopApp) AutoDownloadSettings() (AutoDownloadSettings, error) {
	a.autoDownloadMu.Lock()
	defer a.autoDownloadMu.Unlock()
	return a.inspectAutoDownloadSettings()
}

func (a *DesktopApp) ChooseAutoDownloadDirectory() (AutoDownloadSettings, error) {
	ctx, err := a.dialogContext()
	if err != nil {
		return AutoDownloadSettings{}, err
	}
	if !a.migrationMu.TryLock() {
		return AutoDownloadSettings{}, errors.New("存储迁移正在进行，请稍后再更改自动下载目录")
	}
	defer a.migrationMu.Unlock()

	a.autoDownloadMu.Lock()
	defer a.autoDownloadMu.Unlock()

	current, inspectErr := a.inspectAutoDownloadSettings()
	defaultStartDir := ""
	if inspectErr == nil {
		defaultStartDir = current.Directory
	}
	chosen, err := a.promptAutoDownloadDirectory(ctx, defaultStartDir)
	if err != nil {
		return AutoDownloadSettings{}, err
	}
	trimmed := strings.TrimSpace(chosen)
	if trimmed == "" {
		if inspectErr != nil {
			return AutoDownloadSettings{}, inspectErr
		}
		current.Cancelled = true
		return current, nil
	}
	if err := ctx.Err(); err != nil {
		return AutoDownloadSettings{}, errors.New("应用已关闭，无法保存设置")
	}
	cleanDir, err := workspacesettings.ValidateAutoDownloadCustomDirectory(a.currentDataDir(), trimmed)
	if err != nil {
		return AutoDownloadSettings{}, err
	}
	if rt := a.runtime(); rt != nil && rt.WorkspaceSettings() != nil {
		if _, err := rt.WorkspaceSettings().SetAutoDownloadDirectory(cleanDir); err != nil {
			return AutoDownloadSettings{}, err
		}
		return a.inspectAutoDownloadSettings()
	}
	if err := a.writeAutoDownloadConfig(autoDownloadStoredConfig{CustomDirectory: cleanDir}); err != nil {
		return AutoDownloadSettings{}, err
	}
	return a.inspectAutoDownloadSettings()
}

func (a *DesktopApp) ResetAutoDownloadDirectory() (AutoDownloadSettings, error) {
	if !a.migrationMu.TryLock() {
		return AutoDownloadSettings{}, errors.New("存储迁移正在进行，请稍后再恢复默认目录")
	}
	defer a.migrationMu.Unlock()

	a.autoDownloadMu.Lock()
	defer a.autoDownloadMu.Unlock()

	if rt := a.runtime(); rt != nil && rt.WorkspaceSettings() != nil {
		if _, err := rt.WorkspaceSettings().SetAutoDownloadDirectory(""); err != nil {
			return AutoDownloadSettings{}, err
		}
		return a.inspectAutoDownloadSettings()
	}
	if err := a.writeAutoDownloadConfig(autoDownloadStoredConfig{}); err != nil {
		return AutoDownloadSettings{}, err
	}
	return a.inspectAutoDownloadSettings()
}

func (a *DesktopApp) OpenAutoDownloadDirectory() error {
	if _, err := a.dialogContext(); err != nil {
		return err
	}
	a.autoDownloadMu.Lock()
	target, err := a.ensureAutoDownloadRootDirectory()
	a.autoDownloadMu.Unlock()
	if err != nil {
		return err
	}
	a.mu.RLock()
	openDir := a.openDirectory
	a.mu.RUnlock()
	return openDirectoryInSystemFileManager(target, openDir, "无法打开自动下载文件夹，请在存储设置中检查当前目录。")
}

// SaveAutoDownloadedMedia streams an owned workspace resource straight into the
// configured auto-download root under a sanitized per-project subdirectory.
// The frontend never supplies an arbitrary filesystem destination path.
func (a *DesktopApp) SaveAutoDownloadedMedia(fileName string, resourceID string, projectName string) (AutoDownloadSaveResult, error) {
	id := strings.TrimSpace(resourceID)
	if id == "" {
		return AutoDownloadSaveResult{}, errors.New("没有可导出的本机文件")
	}

	a.autoDownloadMu.Lock()
	rootDir, err := a.ensureAutoDownloadRootDirectory()
	a.autoDownloadMu.Unlock()
	if err != nil {
		return AutoDownloadSaveResult{}, err
	}

	res, err := workspacesettings.SaveAutoDownloadedFile(rootDir, projectName, fileName, maxBatchCollisionTries, func(dest string) error {
		return a.copyMediaExclusive(id, dest)
	})
	if err != nil {
		return AutoDownloadSaveResult{}, err
	}
	return AutoDownloadSaveResult{SavedPath: res.SavedPath, Directory: res.Directory}, nil
}

func (a *DesktopApp) currentDataDir() string {
	a.mu.RLock()
	dataDir := strings.TrimSpace(a.dataDir)
	a.mu.RUnlock()
	return dataDir
}

func (a *DesktopApp) inspectAutoDownloadSettings() (AutoDownloadSettings, error) {
	if rt := a.runtime(); rt != nil && rt.WorkspaceSettings() != nil {
		snap, err := rt.WorkspaceSettings().Get()
		if err != nil {
			return AutoDownloadSettings{}, err
		}
		info := workspacesettings.InspectAutoDownload(a.currentDataDir(), a.targetDownloadsDir(), snap.Preferences.AutoDownloadCustomDir)
		return AutoDownloadSettings{
			Directory:        info.Directory,
			DefaultDirectory: info.DefaultDirectory,
			CustomDirectory:  info.CustomDirectory,
			Available:        info.Available,
		}, nil
	}
	customDir, err := workspacesettings.ReadLegacyAutoDownloadCustomDir(a.currentDataDir())
	if err != nil {
		return AutoDownloadSettings{}, err
	}
	info := workspacesettings.InspectAutoDownload(a.currentDataDir(), a.targetDownloadsDir(), customDir)
	return AutoDownloadSettings{
		Directory:        info.Directory,
		DefaultDirectory: info.DefaultDirectory,
		CustomDirectory:  info.CustomDirectory,
		Available:        info.Available,
	}, nil
}

func (a *DesktopApp) ensureAutoDownloadRootDirectory() (string, error) {
	if rt := a.runtime(); rt != nil && rt.WorkspaceSettings() != nil {
		snap, err := rt.WorkspaceSettings().Get()
		if err != nil {
			return "", err
		}
		return workspacesettings.EnsureAutoDownloadRootDirectory(a.currentDataDir(), a.targetDownloadsDir(), snap.Preferences.AutoDownloadCustomDir)
	}
	customDir, err := workspacesettings.ReadLegacyAutoDownloadCustomDir(a.currentDataDir())
	if err != nil {
		return "", err
	}
	return workspacesettings.EnsureAutoDownloadRootDirectory(a.currentDataDir(), a.targetDownloadsDir(), customDir)
}

func (a *DesktopApp) promptAutoDownloadDirectory(ctx context.Context, currentDir string) (string, error) {
	a.mu.RLock()
	choose := a.chooseAutoDownloadDir
	a.mu.RUnlock()
	if choose != nil {
		return choose(ctx)
	}
	options := wailsruntime.OpenDialogOptions{
		Title:                "选择自动下载保存文件夹",
		CanCreateDirectories: true,
	}
	if currentDir != "" {
		if info, err := os.Stat(currentDir); err == nil && info.IsDir() {
			options.DefaultDirectory = currentDir
		} else if parent := filepath.Dir(currentDir); parent != "" {
			if pInfo, pErr := os.Stat(parent); pErr == nil && pInfo.IsDir() {
				options.DefaultDirectory = parent
			}
		}
	}
	if options.DefaultDirectory == "" {
		if downloadsDir := a.targetDownloadsDir(); downloadsDir != "" {
			options.DefaultDirectory = downloadsDir
		}
	}
	return wailsruntime.OpenDirectoryDialog(ctx, options)
}

func (a *DesktopApp) writeAutoDownloadConfig(cfg autoDownloadStoredConfig) error {
	return workspacesettings.WriteLegacyAutoDownloadCustomDir(a.currentDataDir(), cfg.CustomDirectory)
}
