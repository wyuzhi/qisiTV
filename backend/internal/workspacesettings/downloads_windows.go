//go:build windows

package workspacesettings

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// PlatformDownloadsDir returns the current user's default Downloads folder on Windows.
func PlatformDownloadsDir() string {
	if known, err := windows.KnownFolderPath(windows.FOLDERID_Downloads, 0); err == nil {
		trimmed := strings.TrimSpace(known)
		if trimmed != "" {
			if info, statErr := os.Stat(trimmed); statErr == nil && info.IsDir() {
				return trimmed
			}
		}
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	candidate := filepath.Join(home, "Downloads")
	if info, statErr := os.Stat(candidate); statErr == nil && info.IsDir() {
		return candidate
	}
	return ""
}
