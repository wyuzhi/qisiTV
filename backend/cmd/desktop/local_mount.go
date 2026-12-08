package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	localMountDirTokenTTL = 5 * time.Minute
	maxLocalMountTokens   = 16
)

type localMountDirGrant struct {
	path      string
	expiresAt time.Time
}

// ChooseLocalMountDirectory opens the native directory chooser and returns an
// opaque single-use token (valid for 5 minutes) so the frontend can request
// POST /api/local-mounts without ever supplying arbitrary filesystem paths.
func (a *DesktopApp) ChooseLocalMountDirectory() (string, error) {
	ctx, err := a.dialogContext()
	if err != nil {
		return "", err
	}
	a.localMountMu.Lock()
	defer a.localMountMu.Unlock()

	chosenDir, err := a.promptLocalMountDirectory(ctx)
	if err != nil {
		return "", err
	}
	trimmed := strings.TrimSpace(chosenDir)
	if trimmed == "" {
		return "", nil
	}
	if err := ctx.Err(); err != nil {
		return "", errors.New("应用已关闭，无法选择目录")
	}
	cleanDir := filepath.Clean(trimmed)
	info, statErr := os.Stat(cleanDir)
	if statErr != nil || !info.IsDir() {
		return "", errors.New("所选目录不可用")
	}
	token, err := generateLocalMountDirToken()
	if err != nil {
		return "", errors.New("无法创建目录挂载授权，请重试")
	}
	now := time.Now()
	a.mu.Lock()
	if a.localMountDirTokens == nil {
		a.localMountDirTokens = map[string]localMountDirGrant{}
	}
	for k, grant := range a.localMountDirTokens {
		if now.After(grant.expiresAt) {
			delete(a.localMountDirTokens, k)
		}
	}
	if len(a.localMountDirTokens) >= maxLocalMountTokens {
		var oldestKey string
		var oldestExp time.Time
		for k, grant := range a.localMountDirTokens {
			if oldestKey == "" || grant.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = grant.expiresAt
			}
		}
		if oldestKey != "" {
			delete(a.localMountDirTokens, oldestKey)
		}
	}
	a.localMountDirTokens[token] = localMountDirGrant{
		path:      cleanDir,
		expiresAt: now.Add(localMountDirTokenTTL),
	}
	a.mu.Unlock()
	return token, nil
}

func (a *DesktopApp) consumeLocalMountDirToken(token string) (string, error) {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return "", errors.New("目录挂载授权无效")
	}
	now := time.Now()
	a.mu.Lock()
	grant, ok := a.localMountDirTokens[trimmed]
	if ok {
		delete(a.localMountDirTokens, trimmed)
	}
	for k, item := range a.localMountDirTokens {
		if now.After(item.expiresAt) {
			delete(a.localMountDirTokens, k)
		}
	}
	a.mu.Unlock()
	if !ok || now.After(grant.expiresAt) || strings.TrimSpace(grant.path) == "" {
		return "", errors.New("目录挂载授权已失效，请重新选择目录")
	}
	return grant.path, nil
}

func (a *DesktopApp) promptLocalMountDirectory(ctx context.Context) (string, error) {
	a.mu.RLock()
	choose := a.chooseLocalMountDir
	a.mu.RUnlock()
	if choose != nil {
		return choose(ctx)
	}
	return wailsruntime.OpenDirectoryDialog(ctx, wailsruntime.OpenDialogOptions{
		Title:                "选择要只读挂载的本地目录或 NAS",
		CanCreateDirectories: false,
	})
}

func generateLocalMountDirToken() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
