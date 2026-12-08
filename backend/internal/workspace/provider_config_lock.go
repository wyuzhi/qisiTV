package workspace

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const LocalProviderConfigLockFile = "local-model-config.lock"

var (
	providerConfigLockTimeout      = 5 * time.Second
	providerConfigLockPollInterval = 20 * time.Millisecond
)

func (s *ProviderConfig) lockPath() string {
	return filepath.Join(s.dataDir, LocalProviderConfigLockFile)
}

// lock serializes access across goroutines (s.mu) and across independent local
// processes (desktop, CLI, MCP) via an advisory OS lock file in the workspace.
func (s *ProviderConfig) lock(createDir bool) (func(), error) {
	s.mu.Lock()
	unlockMemory := func() { s.mu.Unlock() }

	if createDir {
		if err := os.MkdirAll(s.dataDir, 0o700); err != nil {
			s.mu.Unlock()
			return nil, wrapConfigIOError("创建本地配置目录失败", err)
		}
	} else {
		if _, err := os.Stat(s.dataDir); errors.Is(err, os.ErrNotExist) {
			return unlockMemory, nil
		}
	}

	file, err := os.OpenFile(s.lockPath(), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		if !createDir && errors.Is(err, os.ErrNotExist) {
			return unlockMemory, nil
		}
		s.mu.Unlock()
		return nil, wrapConfigIOError("打开本地配置锁文件失败", err)
	}

	deadline := time.Now().Add(providerConfigLockTimeout)
	for {
		locked, lockErr := tryLockProviderConfigFile(file)
		if lockErr != nil {
			_ = file.Close()
			s.mu.Unlock()
			return nil, wrapConfigIOError("锁定本地模型配置失败", lockErr)
		}
		if locked {
			return func() {
				unlockProviderConfigFile(file)
				_ = file.Close()
				s.mu.Unlock()
			}, nil
		}
		if time.Now().After(deadline) {
			_ = file.Close()
			s.mu.Unlock()
			return nil, fmt.Errorf("锁定本地模型配置超时: %w", ErrProviderConfigLocked)
		}
		time.Sleep(providerConfigLockPollInterval)
	}
}
