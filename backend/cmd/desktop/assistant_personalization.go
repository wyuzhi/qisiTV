package main

import (
	"qisitv/backend/internal/assistantpersonalization"
)

// OpenAssistantPersonalizationDirectory ensures <dataDir>/assistant (and its prompts/ subdir)
// exists and opens it in the OS file manager so power users can directly edit AGENTS.md or prompts/*.md.
func (a *DesktopApp) OpenAssistantPersonalizationDirectory() error {
	if _, err := a.dialogContext(); err != nil {
		return err
	}
	svc := assistantpersonalization.NewService(a.currentDataDir())
	target, err := svc.EnsureDir()
	if err != nil {
		return err
	}
	a.mu.RLock()
	openDir := a.openDirectory
	a.mu.RUnlock()
	return openDirectoryInSystemFileManager(target, openDir, "无法打开助手个性化配置文件夹，请检查当前数据目录。")
}
