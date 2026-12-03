package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestChooseLocalMountDirectorySingleUseTokenAndDesktopAPI(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.startup(context.Background())
	defer app.shutdown(context.Background())

	mediaDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(mediaDir, "clip.mp4"), []byte("0123456789ABCDEF"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Cancelled picker returns empty token without error.
	app.chooseLocalMountDir = func(context.Context) (string, error) { return "", nil }
	tok, err := app.ChooseLocalMountDirectory()
	if err != nil || tok != "" {
		t.Fatalf("cancelled picker = (%q, %v), want empty", tok, err)
	}

	// Valid directory returns opaque token; never the raw path.
	app.chooseLocalMountDir = func(context.Context) (string, error) { return mediaDir, nil }
	tok, err = app.ChooseLocalMountDirectory()
	if err != nil || tok == "" || tok == mediaDir {
		t.Fatalf("valid picker = (%q, %v)", tok, err)
	}

	// Create mount via desktop AssetServer API with the single-use token.
	body, _ := json.Marshal(map[string]any{"dirToken": tok, "name": "我的素材盘"})
	req := httptest.NewRequest(http.MethodPost, "/api/local-mounts", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	rec := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/local-mounts status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Reusing the same token must fail (single-use).
	reqReuse := httptest.NewRequest(http.MethodPost, "/api/local-mounts", bytes.NewReader(body))
	reqReuse.Header.Set("Content-Type", "application/json")
	reqReuse.Header.Set("Sec-Fetch-Site", "same-origin")
	recReuse := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(recReuse, reqReuse)
	if recReuse.Code != http.StatusBadRequest {
		t.Fatalf("reused dirToken got status=%d, want 400; body=%s", recReuse.Code, recReuse.Body.String())
	}

	// Expired token fails cleanly.
	app.mu.Lock()
	app.localMountDirTokens["expired-token"] = localMountDirGrant{
		path:      mediaDir,
		expiresAt: time.Now().Add(-time.Minute),
	}
	app.mu.Unlock()
	if _, err := app.consumeLocalMountDirToken("expired-token"); err == nil {
		t.Fatal("expected expired token to be rejected")
	}

	// GET /api/local-mounts reports desktopPickerAvailable=true and the created mount.
	listReq := httptest.NewRequest(http.MethodGet, "/api/local-mounts", nil)
	listReq.Header.Set("Sec-Fetch-Site", "same-origin")
	listRec := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /api/local-mounts status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listed struct {
		Code int `json:"code"`
		Data struct {
			DesktopPickerAvailable bool `json:"desktopPickerAvailable"`
			ServerAllowlistEnabled bool `json:"serverAllowlistEnabled"`
			Mounts                 []struct {
				ID        string `json:"id"`
				Name      string `json:"name"`
				ItemCount int64  `json:"itemCount"`
			} `json:"mounts"`
		} `json:"data"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if !listed.Data.DesktopPickerAvailable || listed.Data.ServerAllowlistEnabled || len(listed.Data.Mounts) != 1 || listed.Data.Mounts[0].ItemCount != 1 {
		t.Fatalf("unexpected list response: %+v", listed)
	}
}
