//go:build !windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"infinite-canvas/backend/internal/workspacesettings"
)

func platformDownloadsDir() string {
	return workspacesettings.PlatformDownloadsDir()
}

func revealFileInFileManager(targetPath string) error {
	clean := filepath.Clean(strings.TrimSpace(targetPath))
	if clean == "" || !filepath.IsAbs(clean) || strings.ContainsAny(clean, "\r\n\x00") {
		return errors.New("诊断包文件路径无效")
	}
	info, err := os.Stat(clean)
	if err != nil || info.IsDir() {
		return errors.New("未找到已导出的诊断包文件")
	}
	var command *exec.Cmd
	if runtime.GOOS == "darwin" {
		command = exec.Command("open", "-R", clean)
	} else {
		command = exec.Command("xdg-open", filepath.Dir(clean))
	}
	if err := command.Start(); err != nil {
		return errors.New("无法在文件夹中显示诊断包文件")
	}
	go func() { _ = command.Wait() }()
	return nil
}
