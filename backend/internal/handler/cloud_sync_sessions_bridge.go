package handler

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"infinite-canvas/backend/internal/assistantruntime"
	"infinite-canvas/backend/internal/cloudsync"
)

const (
	sessionSyncHostTimeout    = 20 * time.Second
	sessionSyncMaxHostPayload = 16 << 20
)

type agentHostSessionBridge struct {
	host    *assistantruntime.Host
	dataDir string
}

func newAgentHostSessionBridge(host *assistantruntime.Host, dataDir string) *agentHostSessionBridge {
	return &agentHostSessionBridge{
		host:    host,
		dataDir: strings.TrimSpace(dataDir),
	}
}

// canvasSessionDirKey matches agent-host/session-owner.mjs canvasKey(canvasId).
func canvasSessionDirKey(canvasID string) string {
	sum := sha256.Sum256([]byte(canvasID))
	return hex.EncodeToString(sum[:])[:24]
}

func (b *agentHostSessionBridge) hasLocalDurableSessions(canvasID string) bool {
	if b == nil || b.dataDir == "" || strings.TrimSpace(canvasID) == "" {
		return false
	}
	dir := filepath.Join(b.dataDir, "sessions", canvasSessionDirKey(canvasID), "durable")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			return true
		}
	}
	return false
}

func (b *agentHostSessionBridge) ExportCanvasSessions(ctx context.Context, canvasID string, limit int) ([]cloudsync.PortableSessionExport, error) {
	if b == nil {
		return nil, nil
	}
	// Fast-path: canvases that have never opened the built-in assistant have no
	// durable manifests on disk, so skip cleanly without requiring a running host.
	if !b.hasLocalDurableSessions(canvasID) {
		return nil, nil
	}
	if b.host == nil {
		return nil, errors.New("内置助手宿主未启动")
	}
	if limit <= 0 {
		limit = 10
	}
	reqPath := fmt.Sprintf("/internal/sessions/export?canvasId=%s&limit=%d", url.QueryEscape(canvasID), limit)
	req, err := b.host.NewChildRequest(ctx, http.MethodGet, reqPath, nil)
	if err != nil {
		return nil, errors.New("内置助手宿主未启动")
	}
	resp, err := agentHostClient(b.host, sessionSyncHostTimeout).Do(req)
	if err != nil {
		return nil, errors.New("无法连接内置助手宿主")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, sessionSyncMaxHostPayload))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("导出助手会话失败（HTTP %d）", resp.StatusCode)
	}
	var out struct {
		Sessions []cloudsync.PortableSessionExport `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out.Sessions, nil
}

func (b *agentHostSessionBridge) ImportCanvasSessions(ctx context.Context, canvasID string, sessions []cloudsync.PortableSessionExport) (cloudsync.PortableSessionImportResult, error) {
	if b == nil || len(sessions) == 0 {
		return cloudsync.PortableSessionImportResult{}, nil
	}
	if b.host == nil {
		return cloudsync.PortableSessionImportResult{}, errors.New("内置助手宿主未启动")
	}
	body, err := json.Marshal(map[string]any{
		"canvasId": canvasID,
		"sessions": sessions,
	})
	if err != nil {
		return cloudsync.PortableSessionImportResult{}, err
	}
	req, err := b.host.NewChildRequest(ctx, http.MethodPost, "/internal/sessions/import", bytes.NewReader(body))
	if err != nil {
		return cloudsync.PortableSessionImportResult{}, errors.New("内置助手宿主未启动")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := agentHostClient(b.host, sessionSyncHostTimeout).Do(req)
	if err != nil {
		return cloudsync.PortableSessionImportResult{}, errors.New("无法连接内置助手宿主")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, sessionSyncMaxHostPayload))
	if err != nil {
		return cloudsync.PortableSessionImportResult{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return cloudsync.PortableSessionImportResult{}, fmt.Errorf("导入助手会话失败（HTTP %d）", resp.StatusCode)
	}
	var out cloudsync.PortableSessionImportResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return cloudsync.PortableSessionImportResult{}, err
	}
	return out, nil
}
