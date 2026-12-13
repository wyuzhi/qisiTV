package cloudsync

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
)

func TestCloudSyncTeamSpaceIsolationAndErrorMapping(t *testing.T) {
	var mu sync.Mutex
	seenHeaders := map[string][]string{}
	spaceCanvases := map[string]map[string]CloudCanvasDetail{
		"":         {},
		"team_abc": {},
	}
	blockTeamDownload := false
	teamExpired := false
	blockMemberCap := false
	var lastDeleteBaseRev string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		teamID := strings.TrimSpace(r.Header.Get("X-BeefTV-Team-Id"))
		mu.Lock()
		seenHeaders[r.Method+" "+r.URL.Path] = append(seenHeaders[r.Method+" "+r.URL.Path], teamID)
		expired := teamExpired && teamID == "team_abc"
		blockDL := blockTeamDownload && teamID == "team_abc"
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/beeftv/sync/status":
			canWrite := !expired
			canPurge := teamID == ""
			spaceType := "personal"
			spaceName := "个人空间"
			planCode := "pro"
			if teamID != "" {
				spaceType = "team"
				spaceName = "Studio 创作组"
				planCode = "studio"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"enabled":                      true,
					"user_id":                      7,
					"username":                     "sunny",
					"space_type":                   spaceType,
					"team_id":                      teamID,
					"space_name":                   spaceName,
					"role":                         "member",
					"plan_code":                    planCode,
					"plan_name":                    "Studio 团队版",
					"plan_status":                  "active",
					"quota_bytes":                  int64(200 << 30),
					"used_bytes":                   int64(12 << 20),
					"member_storage_limit_bytes":   int64(20 << 30),
					"member_storage_used_bytes":    int64(4 << 20),
					"monthly_download_limit_bytes": int64(1 << 40),
					"monthly_download_used_bytes":  int64(8 << 20),
					"usage_month":                  "2026-12",
					"can_write":                    canWrite,
					"can_purge_trash":              canPurge,
					"max_blob_bytes":               int64(500 << 20),
					"blob_count":                   3,
					"canvas_count":                 len(spaceCanvases[teamID]),
					"spaces": []map[string]any{
						{"space_type": "personal", "team_id": "", "name": "个人空间", "plan_code": "pro", "can_write": true, "can_purge_trash": true},
						{"space_type": "team", "team_id": "team_abc", "name": "Studio 创作组", "plan_code": "studio", "can_write": canWrite, "can_purge_trash": false},
					},
				},
			})
			return

		case r.Method == http.MethodGet && r.URL.Path == "/v1/beeftv/sync/canvases":
			mu.Lock()
			items := make([]CloudCanvasSummary, 0, len(spaceCanvases[teamID]))
			for _, d := range spaceCanvases[teamID] {
				items = append(items, CloudCanvasSummary{
					CanvasID:      d.CanvasID,
					Title:         d.Title,
					CloudRevision: d.CloudRevision,
					ContentHash:   d.ContentHash,
					UpdatedAt:     d.UpdatedAt,
				})
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"items":    items,
					"has_more": false,
				},
			})
			return

		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/"):
			if expired {
				w.WriteHeader(http.StatusPaymentRequired)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": false,
					"code":    "sync_membership_expired",
					"message": "团队 Studio 会员已到期，当前仅支持拉取备份",
				})
				return
			}
			canvasID := strings.TrimPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/")
			var req PutCanvasRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			now := time.Now().UTC()
			mu.Lock()
			if spaceCanvases[teamID] == nil {
				spaceCanvases[teamID] = map[string]CloudCanvasDetail{}
			}
			prev := spaceCanvases[teamID][canvasID]
			nextRev := prev.CloudRevision + 1
			hash := ComputeContentHash(req.Title, req.PayloadJSON, req.Drawings)
			spaceCanvases[teamID][canvasID] = CloudCanvasDetail{
				CanvasID:      canvasID,
				Title:         req.Title,
				CloudRevision: nextRev,
				ContentHash:   hash,
				PayloadJSON:   req.PayloadJSON,
				Drawings:      req.Drawings,
				Resources:     req.Resources,
				UpdatedAt:     FlexTime{Time: now},
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": PutCanvasResponse{
					CanvasID:      canvasID,
					CloudRevision: nextRev,
					ContentHash:   hash,
					UpdatedAt:     FlexTime{Time: now},
				},
			})
			return

		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/"):
			canvasID := strings.TrimPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/")
			mu.Lock()
			detail, ok := spaceCanvases[teamID][canvasID]
			mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "code": "not_found", "message": "不存在"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": detail})
			return

		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/"):
			canvasID := strings.TrimPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/")
			mu.Lock()
			lastDeleteBaseRev = r.URL.Query().Get("base_revision")
			delete(spaceCanvases[teamID], canvasID)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"deleted": true}})
			return

		case r.Method == http.MethodPost && r.URL.Path == "/v1/beeftv/sync/blobs/presign-upload":
			mu.Lock()
			capExceeded := blockMemberCap && teamID == "team_abc"
			mu.Unlock()
			if capExceeded {
				w.WriteHeader(http.StatusRequestEntityTooLarge)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": false,
					"code":    "sync_member_storage_quota_exceeded",
					"message": "你在当前团队的个人存储上限已满",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"items": []any{}}})
			return

		case r.Method == http.MethodPost && r.URL.Path == "/v1/beeftv/sync/blobs/presign-download":
			if blockDL {
				w.WriteHeader(http.StatusTooManyRequests)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": false,
					"code":    "sync_download_quota_exceeded",
					"message": "团队本月云端下载流量已达上限",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"urls": map[string]string{}, "missing": []string{}}})
			return

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	svc, db, _, localUserID := setupTestDevice(t, srv.URL, "sk-test", "MacBook")

	// Seed a local canvas.
	if err := db.Create(&model.CanvasProject{
		ID:          "c-space-1",
		UserID:      localUserID,
		Title:       "分镜一",
		Revision:    1,
		PayloadJSON: `{"nodes":[],"edges":[]}`,
		UpdatedAt:   time.Now().UTC(),
	}).Error; err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	// 1. Check StatusForSpace returns team metadata and spaces list.
	st, err := svc.StatusForSpace(ctx, localUserID, "team_abc")
	if err != nil {
		t.Fatalf("StatusForSpace(team_abc): %v", err)
	}
	if st.SpaceType != "team" || st.TeamID != "team_abc" || len(st.Spaces) != 2 {
		t.Fatalf("unexpected team status: %+v", st)
	}
	if st.MemberStorageLimitBytes != int64(20<<30) || st.MonthlyDownloadLimitBytes != int64(1<<40) {
		t.Fatalf("missing quota/download fields: %+v", st)
	}
	if st.CanPurgeTrash == nil || *st.CanPurgeTrash {
		t.Fatalf("expected member CanPurgeTrash=false, got %v", st.CanPurgeTrash)
	}

	// 2. Push canvas to personal space first.
	if _, err := svc.PushCanvas(ctx, localUserID, "c-space-1", PushOptions{AutoResolve: true}); err != nil {
		t.Fatalf("PushCanvas personal: %v", err)
	}

	// Listing personal space sees synced; listing team space sees local_only + SyncedElsewhere=true.
	personalList, err := svc.ListCanvasesForSpace(ctx, localUserID, "")
	if err != nil {
		t.Fatalf("ListCanvases personal: %v", err)
	}
	if len(personalList) != 1 || personalList[0].SyncState != SyncStateSynced || personalList[0].SyncedElsewhere {
		t.Fatalf("unexpected personal list: %+v", personalList)
	}

	teamList, err := svc.ListCanvasesForSpace(ctx, localUserID, "team_abc")
	if err != nil {
		t.Fatalf("ListCanvases team: %v", err)
	}
	if len(teamList) != 1 || teamList[0].SyncState != SyncStateLocalOnly || !teamList[0].SyncedElsewhere {
		t.Fatalf("expected local_only + SyncedElsewhere in team space, got: %+v", teamList)
	}

	// 3. Push same canvas to team space; watermark transitions cleanly and sends X-BeefTV-Team-Id.
	if _, err := svc.PushCanvas(ctx, localUserID, "c-space-1", PushOptions{AutoResolve: true, TeamID: "team_abc"}); err != nil {
		t.Fatalf("PushCanvas team: %v", err)
	}
	teamListAfter, err := svc.ListCanvasesForSpace(ctx, localUserID, "team_abc")
	if err != nil {
		t.Fatalf("ListCanvases team after push: %v", err)
	}
	if len(teamListAfter) != 1 || teamListAfter[0].SyncState != SyncStateSynced || teamListAfter[0].TeamID != "team_abc" {
		t.Fatalf("unexpected team list after push: %+v", teamListAfter)
	}

	// Verify X-BeefTV-Team-Id headers were strictly isolated per call.
	mu.Lock()
	putHeaders := append([]string(nil), seenHeaders["PUT /v1/beeftv/sync/canvases/c-space-1"]...)
	mu.Unlock()
	if len(putHeaders) != 2 || putHeaders[0] != "" || putHeaders[1] != "team_abc" {
		t.Fatalf("expected PUT headers [\"\", \"team_abc\"], got %+v", putHeaders)
	}

	// 4. Verify 402, 413 member storage cap, and 429 download quota map cleanly, and cross-space errors/deletes never clobber the active space watermark.
	mu.Lock()
	teamExpired = true
	blockTeamDownload = true
	blockMemberCap = true
	mu.Unlock()

	_, pushErr := svc.PushCanvas(ctx, localUserID, "c-space-1", PushOptions{AutoResolve: true, TeamID: "team_abc"})
	var appErr *kernel.AppError
	if !errors.As(pushErr, &appErr) || appErr.Status != http.StatusPaymentRequired || appErr.Reason != ReasonMembershipExpired {
		t.Fatalf("expected 402 sync_membership_expired, got: %v", pushErr)
	}

	_, upErr := svc.client.PresignUpload(ctx, Credential{Origin: srv.URL, APIKey: "sk-test", TeamID: "team_abc"}, []PresignUploadItem{{SHA256: strings.Repeat("b", 64), SizeBytes: 1024, MimeType: "image/png"}})
	appErr = nil
	if !errors.As(upErr, &appErr) || appErr.Status != http.StatusRequestEntityTooLarge || appErr.Reason != ReasonMemberStorageQuotaExceeded {
		t.Fatalf("expected 413 sync_member_storage_quota_exceeded, got: %v", upErr)
	}

	_, dlErr := svc.client.PresignDownload(ctx, Credential{Origin: srv.URL, APIKey: "sk-test", TeamID: "team_abc"}, []string{strings.Repeat("a", 64)})
	appErr = nil
	if !errors.As(dlErr, &appErr) || appErr.Status != http.StatusTooManyRequests || appErr.Reason != ReasonDownloadQuotaExceeded {
		t.Fatalf("expected 429 sync_download_quota_exceeded, got: %v", dlErr)
	}

	// Cross-space error & cross-space delete (deleting personal copy while watermark is on team_abc) must NOT clobber team_abc watermark.
	svc.recordSyncErrorForSpace(localUserID, "c-space-1", "", errors.New("transient personal error"))
	if err := svc.DeleteCloudCanvasForSpace(ctx, localUserID, "c-space-1", ""); err != nil {
		t.Fatalf("DeleteCloudCanvasForSpace personal: %v", err)
	}
	mu.Lock()
	gotBaseRev := lastDeleteBaseRev
	mu.Unlock()
	if gotBaseRev != "" {
		t.Fatalf("expected cross-space delete to omit base_revision, got %q", gotBaseRev)
	}
	stAfter := svc.loadSyncState(localUserID, "c-space-1")
	if stAfter.TeamID != "team_abc" || stAfter.LastSyncedCloudRev <= 0 || strings.Contains(stAfter.LastError, "transient personal error") {
		t.Fatalf("cross-space error/delete corrupted team watermark: %+v", stAfter)
	}
}
