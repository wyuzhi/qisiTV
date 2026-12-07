package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"infinite-canvas/backend/internal/app"

	"github.com/gin-gonic/gin"
)

func TestUserDataIncrementalRoutesAreRegistered(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	svc := &app.Service{}
	RegisterDesktopUserDataRoutes(router.Group("/api"), svc, svc.CanvasService(), svc.PromptService(), svc.AssetLibraryService(), svc.ResourceService(), svc.PlaybackService(), svc, svc, svc)
	wanted := map[string]bool{
		"GET /api/canvas-projects":               false,
		"GET /api/canvas-projects/:id":           false,
		"PATCH /api/canvas-projects/:id/archive": false,
		"POST /api/assets/batch":                 false,
		"GET /api/resources/storage-usage":       false,
		"PATCH /api/resources/storage-usage":     false,
	}
	for _, route := range router.Routes() {
		key := route.Method + " " + route.Path
		if _, exists := wanted[key]; exists {
			wanted[key] = true
		}
	}
	for route, found := range wanted {
		if !found {
			t.Errorf("missing route: %s", route)
		}
	}
}

func TestCanvasProjectArchiveEndpointAndPageFilter(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	api := env.router.Group("/api")
	RegisterDesktopUserDataRoutes(
		api,
		env.service,
		env.service.CanvasService(),
		env.service.PromptService(),
		env.service.AssetLibraryService(),
		env.service.ResourceService(),
		env.service.PlaybackService(),
		env.service,
		env.service,
		env.service,
	)

	// Missing archived field must return 400.
	badRec := httptest.NewRecorder()
	badReq := httptest.NewRequest(http.MethodPatch, "/api/canvas-projects/"+env.canvasID+"/archive", bytes.NewBufferString(`{}`))
	badReq.Header.Set("Content-Type", "application/json")
	env.router.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("missing archived status = %d, want 400 (body=%s)", badRec.Code, badRec.Body.String())
	}

	// Archive the canvas.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPatch, "/api/canvas-projects/"+env.canvasID+"/archive", bytes.NewBufferString(`{"archived":true}`))
	req.Header.Set("Content-Type", "application/json")
	env.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("archive status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var archivedResp struct {
		Data struct {
			ArchivedAt  string   `json:"archivedAt"`
			ArchivedIDs []string `json:"archivedIds"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &archivedResp); err != nil {
		t.Fatalf("decode archive resp: %v", err)
	}
	if archivedResp.Data.ArchivedAt == "" || len(archivedResp.Data.ArchivedIDs) != 1 || archivedResp.Data.ArchivedIDs[0] != env.canvasID {
		t.Fatalf("unexpected archive resp: %+v", archivedResp)
	}

	// GET ?page=1&archived=archived must return it; ?page=1&archived=active must exclude it.
	listArchived := httptest.NewRecorder()
	env.router.ServeHTTP(listArchived, httptest.NewRequest(http.MethodGet, "/api/canvas-projects?page=1&pageSize=20&archived=archived", nil))
	if listArchived.Code != http.StatusOK {
		t.Fatalf("list archived status = %d", listArchived.Code)
	}
	var archivedPage struct {
		Data struct {
			Total    int `json:"total"`
			Projects []struct {
				ID         string `json:"id"`
				ArchivedAt string `json:"archivedAt"`
			} `json:"projects"`
		} `json:"data"`
	}
	if err := json.Unmarshal(listArchived.Body.Bytes(), &archivedPage); err != nil {
		t.Fatalf("decode archived page: %v", err)
	}
	if archivedPage.Data.Total != 1 || len(archivedPage.Data.Projects) != 1 || archivedPage.Data.Projects[0].ArchivedAt == "" {
		t.Fatalf("unexpected archived page: %+v", archivedPage)
	}

	listActive := httptest.NewRecorder()
	env.router.ServeHTTP(listActive, httptest.NewRequest(http.MethodGet, "/api/canvas-projects?page=1&pageSize=20&archived=active", nil))
	if listActive.Code != http.StatusOK {
		t.Fatalf("list active status = %d", listActive.Code)
	}
	var activePage struct {
		Data struct {
			Total int `json:"total"`
		} `json:"data"`
	}
	if err := json.Unmarshal(listActive.Body.Bytes(), &activePage); err != nil {
		t.Fatalf("decode active page: %v", err)
	}
	if activePage.Data.Total != 0 {
		t.Fatalf("active total = %d, want 0", activePage.Data.Total)
	}

	// Restore the canvas.
	restoreRec := httptest.NewRecorder()
	restoreReq := httptest.NewRequest(http.MethodPatch, "/api/canvas-projects/"+env.canvasID+"/archive", bytes.NewBufferString(`{"archived":false}`))
	restoreReq.Header.Set("Content-Type", "application/json")
	env.router.ServeHTTP(restoreRec, restoreReq)
	if restoreRec.Code != http.StatusOK {
		t.Fatalf("restore status = %d, want 200 (body=%s)", restoreRec.Code, restoreRec.Body.String())
	}
}
