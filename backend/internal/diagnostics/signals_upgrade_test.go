package diagnostics_test

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"infinite-canvas/backend/internal/assistantdiagnostics"
	"infinite-canvas/backend/internal/assistantmcp"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/diagnostics"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/plugins"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/supporttrace"
	localtask "infinite-canvas/backend/internal/task"
)

type stubBeefTVStatus struct{ summary beeftv.DiagnosticSummary }

func (s stubBeefTVStatus) DiagnosticStatus() beeftv.DiagnosticSummary { return s.summary }

type stubPlugins struct{ views []plugins.View }

func (s stubPlugins) Plugins() []plugins.View { return s.views }

type staticTraceFixture struct{ events []supporttrace.Event }

func (f staticTraceFixture) Snapshot(string, time.Time, time.Time) (supporttrace.Snapshot, error) {
	return supporttrace.Snapshot{
		Events:   f.events,
		Coverage: supporttrace.Coverage{Status: "complete", Records: len(f.events), RetentionHours: 168, MaxBytes: 8 << 20},
	}, nil
}

func readZIPFiles(t *testing.T, data []byte) map[string]string {
	t.Helper()
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	files := make(map[string]string, len(archive.File))
	for _, file := range archive.File {
		rc, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		files[file.Name] = string(body)
	}
	return files
}

func TestDiagnosticsExtractsToolFailureReasonsWithoutRawTextLeak(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	sessionUUID := "11111111-2222-3333-4444-555555555555"
	sessionID := "durable:" + sessionUUID
	canvasHash := sha256.Sum256([]byte("canvas-1"))
	sessionsDir := filepath.Join(dir, "sessions", hex.EncodeToString(canvasHash[:])[:24], "durable")
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifestBytes, _ := json.Marshal(map[string]string{
		"canvasId":  "canvas-1",
		"sessionId": sessionID,
		"version":   "1.0.4",
	})
	if err := os.WriteFile(filepath.Join(sessionsDir, sessionUUID+".json"), manifestBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(sessionsDir, sessionUUID+".sqlite")
	rawDB, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	_, err = rawDB.Exec(`
		CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL);
		INSERT INTO durable_schema (singleton, version) VALUES (1, 2);
		CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, commit_seq INTEGER NOT NULL, record TEXT NOT NULL);
	`)
	if err != nil {
		t.Fatal(err)
	}
	ts := now.Add(-time.Minute).UnixMilli()
	entries := []string{
		// 1) Native Pi 1.6.0 details.errorReason
		`{"model":[{"role":"toolResult","toolName":"canvas_nodes_create","toolCallId":"c1","isError":true,"details":{"errorReason":"duplicate_node_title"},"content":[{"type":"text","text":"duplicate_node_title: 敏感节点标题"}],"timestamp":` + jsonInt(ts) + `}]}`,
		// 2) Historical content[0].text prefix match inside SQLite
		`{"model":[{"role":"toolResult","toolName":"canvas_node_update","toolCallId":"c2","isError":true,"content":[{"type":"text","text":"stale_revision: 画布已被修改-私密内容"}],"timestamp":` + jsonInt(ts+1000) + `}]}`,
		// 3) Pi harness data.diagnostics[0].code
		`{"model":[{"role":"toolResult","toolName":"canvas_edge_create","toolCallId":"c3","isError":true,"content":[{"type":"text","text":"invalid schema private-arg"}],"timestamp":` + jsonInt(ts+2000) + `}],"data":{"diagnostics":[{"severity":"error","code":"invalid_arguments","message":"bad field private-arg"}]}}`,
		// 4) Arbitrary private error must NOT match allowlist or leak
		`{"model":[{"role":"toolResult","toolName":"mcp_custom","toolCallId":"c4","isError":true,"content":[{"type":"text","text":"sk-liveSecretKey999: private prompt body"}],"timestamp":` + jsonInt(ts+3000) + `}]}`,
	}
	for i, rec := range entries {
		if _, err := rawDB.Exec(`INSERT INTO entries (commit_seq, record) VALUES (?, ?)`, i+1, rec); err != nil {
			t.Fatal(err)
		}
	}

	gormDB, err := gorm.Open(sqlite.Open("file:diag-tool-reasons-test?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := gormDB.AutoMigrate(&model.Task{}, &model.TaskLog{}, &model.ApiCallLog{}, &model.CanvasProject{}, &model.AssistantTurn{}); err != nil {
		t.Fatal(err)
	}
	if err := gormDB.Create(&model.AssistantTurn{
		TurnID: "turn-1", UserID: "user-1", CanvasID: "canvas-1", DurableSessionID: sessionID,
		State: "settled", CreatedAt: now.Add(-2 * time.Minute), UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	svc := diagnostics.New(diagnostics.Dependencies{
		Store:             repository.New(gormDB),
		DataDir:           dir,
		AssistantEvidence: assistantdiagnostics.New(dir),
		Now:               func() time.Time { return now },
	})
	bundle, err := svc.Export("user-1", diagnostics.ExportRequest{
		From: now.Add(-10 * time.Minute).Format(time.RFC3339Nano),
		To:   now.Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	files := readZIPFiles(t, bundle.Data)
	runtimeJSONL := files["backend/assistant-runtime.jsonl"]
	for _, secret := range []string{"敏感节点标题", "私密内容", "private-arg", "sk-liveSecretKey999", "private prompt body"} {
		if strings.Contains(runtimeJSONL, secret) {
			t.Fatalf("assistant-runtime.jsonl leaked raw text %q: %s", secret, runtimeJSONL)
		}
	}
	for _, want := range []string{`"failureReason":"duplicate_node_title"`, `"failureReason":"stale_revision"`, `"failureReason":"invalid_arguments"`} {
		if !strings.Contains(runtimeJSONL, want) {
			t.Fatalf("assistant-runtime.jsonl missing %s: %s", want, runtimeJSONL)
		}
	}

	findings, err := diagnostics.AnalyzeBundle(bundle.Data)
	if err != nil {
		t.Fatal(err)
	}
	reasons := map[string]diagnostics.Finding{}
	for _, f := range findings {
		reasons[f.Reason] = f
	}
	for _, code := range []string{"duplicate_node_title", "stale_revision", "invalid_arguments"} {
		f, ok := reasons[code]
		if !ok || f.Status != "confirmed" || f.Stage != "assistant_tool" {
			t.Fatalf("expected confirmed assistant_tool finding for %q, got %+v", code, findings)
		}
		for _, m := range f.MissingEvidence {
			if m == "tool_failure_reason" {
				t.Fatalf("finding %q unexpectedly reported missing tool_failure_reason: %+v", code, f)
			}
		}
	}
}

func TestDiagnosticsExportsNetworkEcosystemRenderHostAndCertTimeFindings(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)

	mcpStore := assistantmcp.NewStore(dir)
	enabled := true
	cmd := "/usr/local/bin/secret-cua"
	args := []string{"--token", "super-secret-arg"}
	if _, err := mcpStore.Upsert(assistantmcp.UpsertInput{
		Name:      "cua-driver",
		Transport: "stdio",
		Enabled:   &enabled,
		Command:   &cmd,
		Args:      &args,
		Env:       map[string]string{"API_SECRET": "mcp-env-secret"},
	}); err != nil {
		t.Fatal(err)
	}

	gormDB, err := gorm.Open(sqlite.Open("file:diag-signals-full-test?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := gormDB.AutoMigrate(
		&model.Task{}, &model.TaskLog{}, &model.ApiCallLog{}, &model.CanvasProject{},
		&model.LocalMount{}, &model.AssistantProductionMandate{},
	); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(gormDB)

	// Local mounts: owner + foreign user (foreign must never be counted; paths/names must never leak).
	if err := gormDB.Create(&model.LocalMount{
		ID: "mount-1", UserID: "user-1", Name: "私密客户素材盘", RootPath: "/Volumes/PrivateClientNAS/secret-folder",
		ItemCount: 42, LastScanError: "open /Volumes/PrivateClientNAS/secret-folder: permission denied",
		CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := gormDB.Create(&model.LocalMount{
		ID: "mount-foreign", UserID: "user-2", Name: "Foreign", RootPath: "/Volumes/Foreign",
		ItemCount: 999, LastScanError: "timeout", CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// Production mandates: owner + foreign.
	if err := gormDB.Create(&model.AssistantProductionMandate{
		ID: "m-1", UserID: "user-1", CanvasID: "c-1", Status: model.MandateStatusActive, CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := gormDB.Create(&model.AssistantProductionMandate{
		ID: "m-2", UserID: "user-1", CanvasID: "c-1", Status: model.MandateStatusExhausted, CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := gormDB.Create(&model.AssistantProductionMandate{
		ID: "m-foreign", UserID: "user-2", CanvasID: "c-2", Status: model.MandateStatusActive, CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// A4: Failed timeline render task via FailTimelineTask.
	leaseExp := time.Now().Add(time.Minute)
	renderTask := model.Task{
		ID: "task-render-stall", UserID: "user-1", ProjectID: "c-1",
		Type: model.TaskTypeTimelineRender, Status: model.TaskStatusRunning,
		LeaseOwner: "worker-1", LeaseExpiresAt: &leaseExp, CreatedAt: now.Add(-time.Minute), UpdatedAt: now,
	}
	if err := gormDB.Create(&renderTask).Error; err != nil {
		t.Fatal(err)
	}
	if err := localtask.FailTimelineTask(repo, nil, &renderTask, "渲染失败", "ffmpeg 渲染停滞无进度，已中止"); err != nil {
		t.Fatal(err)
	}

	// A5: Certificate clock-skew failed task.
	certTask := model.Task{
		ID: "task-cert-skew", UserID: "user-1", ProjectID: "c-1",
		Type: "canvas_image", Status: model.TaskStatusFailed,
		Error:     "Post https://beeftv.cn/v1/images: x509: certificate has expired or is not yet valid",
		CreatedAt: now.Add(-time.Minute), UpdatedAt: now,
	}
	if err := gormDB.Create(&certTask).Error; err != nil {
		t.Fatal(err)
	}

	svc := diagnostics.New(diagnostics.Dependencies{
		Store:   repo,
		DataDir: dir,
		Now:     func() time.Time { return now },
		BeefTV: stubBeefTVStatus{summary: beeftv.DiagnosticSummary{
			State:           beeftv.StateConnected,
			OriginHost:      "https://beeftv.cn/v1?secret=nope",
			CatalogFailed:   true,
			CatalogSyncedAt: now.Format(time.RFC3339),
			ErrorReason:     beeftv.CertificateTimeHint,
		}},
		Plugins: stubPlugins{views: []plugins.View{{
			Manifest: plugins.ManifestView{ID: "acme.demo", Version: "1.2.3"},
			Source:   "user",
			Status:   "error",
			Error:    "read /Users/private/plugin/manifest.json: permission denied",
		}}},
		TraceSource: staticTraceFixture{events: []supporttrace.Event{{
			ID: "host-crash-1", Name: "assistant.host", Phase: "event",
			Fields:    supporttrace.Fields{UserID: "user-1", Reason: "host_exited_unexpectedly"},
			Timestamp: now.Add(-30 * time.Second),
		}}},
	})

	bundle, err := svc.Export("user-1", diagnostics.ExportRequest{
		From: now.Add(-10 * time.Minute).Format(time.RFC3339Nano),
		To:   now.Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	files := readZIPFiles(t, bundle.Data)

	// Verify context/network-and-account.json
	netJSON := files["context/network-and-account.json"]
	if !strings.Contains(netJSON, `"beeftvOriginHost": "beeftv.cn"`) || !strings.Contains(netJSON, `"beeftvState": "connected"`) || !strings.Contains(netJSON, `"catalogErrorCode": "clock_skew_or_cert_time"`) {
		t.Fatalf("unexpected network-and-account.json: %s", netJSON)
	}
	if strings.Contains(netJSON, "secret=nope") {
		t.Fatalf("network-and-account.json leaked URL query: %s", netJSON)
	}

	// Verify context/ecosystem.json has zero secrets/paths/foreign data
	ecoJSON := files["context/ecosystem.json"]
	for _, secret := range []string{"secret-cua", "super-secret-arg", "mcp-env-secret", "私密客户素材盘", "PrivateClientNAS", "secret-folder", "/Users/private", "999"} {
		if strings.Contains(ecoJSON, secret) {
			t.Fatalf("ecosystem.json leaked %q: %s", secret, ecoJSON)
		}
	}
	var eco diagnostics.EcosystemSummary
	if err := json.Unmarshal([]byte(ecoJSON), &eco); err != nil {
		t.Fatalf("invalid ecosystem.json: %v", err)
	}
	if len(eco.MCPServers) != 1 || eco.MCPServers[0].Name != "cua-driver" || !eco.MCPServers[0].Enabled {
		t.Fatalf("unexpected MCP summary: %+v", eco.MCPServers)
	}
	if len(eco.Plugins) != 1 || eco.Plugins[0].ID != "acme.demo" || eco.Plugins[0].ErrorCode != "permission_denied" {
		t.Fatalf("unexpected plugin summary: %+v", eco.Plugins)
	}
	if eco.LocalMounts == nil || eco.LocalMounts.Count != 1 || eco.LocalMounts.TotalItems != 42 || eco.LocalMounts.FailedCount != 1 || len(eco.LocalMounts.ScanErrorCodes) != 1 || eco.LocalMounts.ScanErrorCodes[0] != "permission_denied" {
		t.Fatalf("unexpected localMounts summary: %+v", eco.LocalMounts)
	}
	if eco.Mandates == nil || eco.Mandates.ActiveCount != 1 || eco.Mandates.ExhaustedCount != 1 {
		t.Fatalf("unexpected mandates summary: %+v", eco.Mandates)
	}

	// Verify offline AnalyzeBundle recognizes A3 (host crash), A4 (render stall), A5 (cert time)
	findings, err := diagnostics.AnalyzeBundle(bundle.Data)
	if err != nil {
		t.Fatal(err)
	}
	byReason := map[string]diagnostics.Finding{}
	for _, f := range findings {
		byReason[f.Reason] = f
	}
	if byReason["ffmpeg_stalled"].Status != "confirmed" || byReason["ffmpeg_stalled"].Stage != "local_render/stall" {
		t.Fatalf("expected confirmed local_render/stall ffmpeg_stalled finding, got %+v", findings)
	}
	if byReason["clock_skew_or_cert_time"].Status != "confirmed" || byReason["clock_skew_or_cert_time"].Stage != "local_network/tls" {
		t.Fatalf("expected confirmed clock_skew_or_cert_time finding, got %+v", findings)
	}
	if byReason["host_exited_unexpectedly"].Status != "confirmed" || byReason["host_exited_unexpectedly"].Stage != "assistant_host" {
		t.Fatalf("expected confirmed assistant_host finding, got %+v", findings)
	}
}

func jsonInt(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
