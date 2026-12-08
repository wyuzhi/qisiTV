package workspace

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const corruptRecoveryPrefix = "local-model-config.corrupt-"

// RecoverCorruptLocalModelConfig quarantines unreadable corrupt primary/backup
// config files under UTC-timestamped filenames (never deleting them) and writes
// a fresh default config and backup. It refuses with ErrProviderConfigHealthy
// whenever the current config is healthy or already recoverable from backup.
func (s *ProviderConfig) RecoverCorruptLocalModelConfig() ([]string, error) {
	unlock, err := s.lock(true)
	if err != nil {
		return nil, err
	}
	defer unlock()

	_, _, _, readErr := s.readDocumentWithBackup()
	if readErr == nil {
		return nil, ErrProviderConfigHealthy
	}
	if !errors.Is(readErr, ErrMalformedProviderConfig) {
		return nil, readErr
	}

	// Pre-encode the clean replacement before touching any on-disk file so an
	// unreadable or invalid .settings-key fails without quarantining anything.
	canonical, err := s.encodeStoredDocument(newProviderState(map[string]any{}, 0))
	if err != nil {
		return nil, fmt.Errorf("编码默认本地模型配置失败: %w", err)
	}
	if err := os.Chmod(s.dataDir, 0o700); err != nil {
		return nil, wrapConfigIOError("设置本地配置目录权限失败", err)
	}

	stamp := nowConfigUTC().Format("20060102T150405Z")
	type quarantineMove struct {
		src       string
		dst       string
		isSymlink bool
	}
	var moves []quarantineMove
	for _, candidate := range []struct {
		path    string
		suffix  string
		errDesc string
	}{
		{path: s.path(), suffix: ".json", errDesc: "检查损坏的本地模型配置失败"},
		{path: s.backupPath(), suffix: ".bak.json", errDesc: "检查损坏的模型配置备份失败"},
	} {
		info, statErr := os.Lstat(candidate.path)
		if errors.Is(statErr, os.ErrNotExist) {
			continue
		}
		if statErr != nil {
			return nil, wrapConfigIOError(candidate.errDesc, statErr)
		}
		if info.IsDir() {
			return nil, fmt.Errorf("%s: 目标是目录而非配置文件", candidate.errDesc)
		}
		moves = append(moves, quarantineMove{
			src:       candidate.path,
			dst:       s.nextCorruptRecoveryPath(stamp, candidate.suffix),
			isSymlink: info.Mode()&os.ModeSymlink != 0,
		})
	}

	// Pre-write and fsync both clean replacement temp files before moving any
	// corrupt original so ENOSPC / write failures never leave the workspace missing both files.
	primaryTmp, err := writeTempConfigFile(s.dataDir, ".local-model-config-*", canonical)
	if err != nil {
		return nil, err
	}
	defer os.Remove(primaryTmp)

	backupTmp, err := writeTempConfigFile(s.dataDir, ".local-model-config-backup-*", canonical)
	if err != nil {
		return nil, err
	}
	defer os.Remove(backupTmp)

	quarantined := make([]string, 0, len(moves))
	completed := make([]quarantineMove, 0, len(moves))
	rollbackQuarantine := func() {
		for i := len(completed) - 1; i >= 0; i-- {
			_ = renameConfigFile(completed[i].dst, completed[i].src)
		}
	}
	for _, move := range moves {
		if err := replaceConfigFile(move.src, move.dst); err != nil {
			rollbackQuarantine()
			return nil, wrapConfigIOError("隔离损坏的本地模型配置失败", err)
		}
		if !move.isSymlink {
			_ = os.Chmod(move.dst, 0o600)
		}
		completed = append(completed, move)
		quarantined = append(quarantined, filepath.Base(move.dst))
	}

	if err := replaceConfigFile(primaryTmp, s.path()); err != nil {
		rollbackQuarantine()
		return nil, wrapConfigIOError("替换本地模型配置失败", err)
	}
	if err := os.Chmod(s.path(), 0o600); err != nil {
		_ = os.Remove(s.path())
		rollbackQuarantine()
		return nil, wrapConfigIOError("设置本地配置权限失败", err)
	}
	if err := replaceConfigFile(backupTmp, s.backupPath()); err != nil {
		_ = os.Remove(s.path())
		rollbackQuarantine()
		return nil, wrapConfigIOError("替换模型配置备份失败", err)
	}
	if err := os.Chmod(s.backupPath(), 0o600); err != nil {
		_ = os.Remove(s.backupPath())
		_ = os.Remove(s.path())
		rollbackQuarantine()
		return nil, wrapConfigIOError("设置模型配置备份权限失败", err)
	}
	if directory, err := os.Open(s.dataDir); err == nil {
		_ = directory.Sync()
		_ = directory.Close()
	}
	return quarantined, nil
}

func (s *ProviderConfig) nextCorruptRecoveryPath(stamp, suffix string) string {
	base := filepath.Join(s.dataDir, corruptRecoveryPrefix+stamp)
	candidate := base + suffix
	if _, err := os.Lstat(candidate); errors.Is(err, os.ErrNotExist) {
		return candidate
	}
	for index := 1; index < 1000; index++ {
		numbered := fmt.Sprintf("%s-%03d%s", base, index, suffix)
		if _, err := os.Lstat(numbered); errors.Is(err, os.ErrNotExist) {
			return numbered
		}
	}
	return fmt.Sprintf("%s-%d%s", base, time.Now().UnixNano(), suffix)
}
