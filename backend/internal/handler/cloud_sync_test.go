package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/cloudsync"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"

	"github.com/gin-gonic/gin"
)

type stubCloudSyncOwners struct {
	user *model.User
}

func (s stubCloudSyncOwners) WorkspaceOwner(string) (*model.User, error) { return s.user, nil }
func (s stubCloudSyncOwners) LocalWorkspaceOwner() (*model.User, error)  { return s.user, nil }

func newCloudSyncMockRemote(t *testing.T) *httptest.Server {
	t.Helper()
	var mu sync.Mutex
	canvases := map[string]cloudsync.CloudCanvasDetail{}
	revs := map[string][]cloudsync.SyncRevisionDetail{}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-handler-test" {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "message": "unauthorized"})
			return
		}
		path := strings.TrimPrefix(r.URL.Path, "/v1/beeftv/sync")
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && path == "/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"enabled": true, "user_id": 7, "username": "alice",
					"used_bytes": 1024, "quota_bytes": 1073741824,
					"canvas_count": len(canvases), "blob_count": 0, "max_blob_bytes": 524288000,
				},
			})
		case r.Method == http.MethodGet && path == "/canvases":
			items := make([]cloudsync.CloudCanvasSummary, 0, len(canvases))
			for _, c := range canvases {
				items = append(items, cloudsync.CloudCanvasSummary{
					CanvasID: c.CanvasID, Title: c.Title, CloudRevision: c.CloudRevision,
					ContentHash: c.ContentHash, LastEditorName: c.LastEditorName, LastDeviceName: c.LastDeviceName,
					UpdatedAt: c.UpdatedAt, CreatedAt: c.CreatedAt,
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"items": items}})
		case r.Method == http.MethodPost && path == "/trash/purge":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"purged_canvases": 1, "freed_blobs": 2, "freed_bytes": 2048,
					"used_bytes": 0, "quota_bytes": 1073741824,
				},
			})
		case strings.HasPrefix(path, "/canvases/"):
			rest := strings.TrimPrefix(path, "/canvases/")
			parts := strings.Split(rest, "/")
			id := parts[0]
			if len(parts) == 2 && parts[1] == "revisions" && r.Method == http.MethodGet {
				var items []cloudsync.SyncRevisionSummary
				for _, rv := range revs[id] {
					items = append(items, cloudsync.SyncRevisionSummary{
						CloudRevision: rv.CloudRevision, Title: rv.Title, Summary: rv.Summary,
						ActorName: rv.ActorName, DeviceName: rv.DeviceName, CreatedAt: rv.CreatedAt,
					})
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"items": items}})
				return
			}
			if len(parts) == 3 && parts[1] == "revisions" && r.Method == http.MethodGet {
				for _, rv := range revs[id] {
					if rv.CloudRevision == 1 && parts[2] == "1" {
						_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": rv})
						return
					}
				}
				w.WriteHeader(http.StatusNotFound)
				return
			}
			switch r.Method {
			case http.MethodPut:
				var req cloudsync.PutCanvasRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				existing, ok := canvases[id]
				if ok && req.BaseRevision != existing.CloudRevision {
					w.WriteHeader(http.StatusConflict)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"success": false,
						"code":    cloudsync.ReasonRevisionConflict,
						"message": "conflict",
						"data": cloudsync.ConflictInfo{
							CanvasID: id, ServerRevision: existing.CloudRevision, ServerEditorName: "alice",
						},
					})
					return
				}
				now := cloudsync.FlexTime{Time: time.Now().UTC()}
				nextRev := existing.CloudRevision + 1
				detail := cloudsync.CloudCanvasDetail{
					CanvasID: id, Title: req.Title, CloudRevision: nextRev, PayloadJSON: req.PayloadJSON,
					LastEditorName: "alice", LastDeviceName: req.DeviceName, UpdatedAt: now, CreatedAt: now,
				}
				canvases[id] = detail
				revs[id] = append(revs[id], cloudsync.SyncRevisionDetail{
					CloudRevision: nextRev, Title: req.Title, PayloadJSON: req.PayloadJSON,
					Summary: req.Summary, ActorName: "alice", DeviceName: req.DeviceName, CreatedAt: now,
				})
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": true,
					"data": cloudsync.PutCanvasResponse{
						CanvasID: id, CloudRevision: nextRev, LastEditorName: "alice", LastDeviceName: req.DeviceName, UpdatedAt: now,
					},
				})
			case http.MethodGet:
				c, ok := canvases[id]
				if !ok {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": c})
			case http.MethodDelete:
				delete(canvases, id)
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"deleted": true}})
			}
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestCloudSyncRoutesFullLifecycleAndErrors(t *testing.T) {
	gin.SetMode(gin.TestMode)
	remote := newCloudSyncMockRemote(t)
	dir := t.TempDir()
	db, err := database.Open(database.Config{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}

	user := &model.User{ID: "owner-1"}
	now := time.Now().UTC()
	if err := db.Create(&model.CanvasProject{
		ID:          "c-route",
		UserID:      user.ID,
		Title:       "路由测试画布",
		PayloadJSON: `{"id":"c-route","title":"路由测试画布","nodes":[{"id":"n1","title":"节点1"}],"connections":[]}`,
		Revision:    1,
		CreatedAt:   now,
		UpdatedAt:   now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	svc := cloudsync.NewService(db, asset.NewFileStore(dir), canvas.New(repository.New(db), nil), cloudsync.StaticCredentialProvider{
		Origin: remote.URL, APIKey: "sk-handler-test", AccountName: "alice",
	}, "Test-Mac")
	svc.SetTempDir(cloudsync.DefaultTempDir(dir))

	router := gin.New()
	RegisterCloudSyncRoutes(router.Group("/api"), stubCloudSyncOwners{user: user}, svc)

	doReq := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	// 1. GET /api/cloud-sync/status
	if w := doReq(http.MethodGet, "/api/cloud-sync/status", ""); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"connected":true`)) {
		t.Fatalf("status failed: %d %s", w.Code, w.Body.String())
	}

	// 2. POST /api/cloud-sync/canvases/c-route/push
	if w := doReq(http.MethodPost, "/api/cloud-sync/canvases/c-route/push", `{"summary":"首次推送"}`); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"cloudRevision":1`)) {
		t.Fatalf("push failed: %d %s", w.Code, w.Body.String())
	}

	// 3. GET /api/cloud-sync/canvases
	if w := doReq(http.MethodGet, "/api/cloud-sync/canvases", ""); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"syncState":"synced"`)) {
		t.Fatalf("list canvases failed: %d %s", w.Code, w.Body.String())
	}

	// 4. GET /api/cloud-sync/canvases/c-route/revisions
	if w := doReq(http.MethodGet, "/api/cloud-sync/canvases/c-route/revisions?limit=10", ""); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"cloud_revision":1`)) {
		t.Fatalf("revisions failed: %d %s", w.Code, w.Body.String())
	}

	// 5. POST /api/cloud-sync/canvases/c-route/pull
	if w := doReq(http.MethodPost, "/api/cloud-sync/canvases/c-route/pull", `{}`); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"cloudRevision":1`)) {
		t.Fatalf("pull failed: %d %s", w.Code, w.Body.String())
	}

	// 6. POST /api/cloud-sync/canvases/c-route/revisions/1/restore (pushes restored head rev 2 to cloud)
	if w := doReq(http.MethodPost, "/api/cloud-sync/canvases/c-route/revisions/1/restore", ""); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"restoredCloudRev":1`)) || !bytes.Contains(w.Body.Bytes(), []byte(`"cloudRevision":2`)) {
		t.Fatalf("restore failed: %d %s", w.Code, w.Body.String())
	}

	// 7. 409 conflict envelope when AutoResolve=false and stale base revision.
	_ = db.Model(&model.CloudSyncCanvasState{}).Where("canvas_id = ?", "c-route").Update("last_synced_cloud_rev", 0).Error
	if w := doReq(http.MethodPost, "/api/cloud-sync/canvases/c-route/push", `{"autoResolve":false}`); w.Code != http.StatusConflict || !bytes.Contains(w.Body.Bytes(), []byte(`"reason":"sync_revision_conflict"`)) {
		t.Fatalf("expected 409 sync_revision_conflict, got %d %s", w.Code, w.Body.String())
	}

	// 8. DELETE /api/cloud-sync/canvases/c-route
	if w := doReq(http.MethodDelete, "/api/cloud-sync/canvases/c-route", ""); w.Code != http.StatusOK {
		t.Fatalf("delete failed: %d %s", w.Code, w.Body.String())
	}

	// 8b. POST /api/cloud-sync/trash/purge
	if w := doReq(http.MethodPost, "/api/cloud-sync/trash/purge", `{}`); w.Code != http.StatusOK || !bytes.Contains(w.Body.Bytes(), []byte(`"freed_bytes":2048`)) {
		t.Fatalf("trash purge failed: %d %s", w.Code, w.Body.String())
	}

	// 9. Nil service returns 503.
	nilRouter := gin.New()
	RegisterCloudSyncRoutes(nilRouter.Group("/api"), stubCloudSyncOwners{user: user}, nil)
	w := httptest.NewRecorder()
	nilRouter.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/cloud-sync/status", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when service nil, got %d", w.Code)
	}
}
