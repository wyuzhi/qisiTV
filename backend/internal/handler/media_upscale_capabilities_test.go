package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"qisitv/backend/internal/app"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/topaz"
)

type stubMediaCapabilitiesService struct {
	userID        string
	upscaleUsers  []string
	subtitleUsers []string
}

func (s *stubMediaCapabilitiesService) WorkspaceOwner(string) (*model.User, error) {
	return &model.User{ID: s.userID}, nil
}
func (s *stubMediaCapabilitiesService) LocalWorkspaceOwner() (*model.User, error) {
	return &model.User{ID: s.userID}, nil
}
func (s *stubMediaCapabilitiesService) RuntimePolicy() (app.RuntimePolicySetting, error) {
	return app.RuntimePolicySetting{Request: app.RuntimeRequestPolicy{TaskCreatePerMinute: 60}}, nil
}
func (s *stubMediaCapabilitiesService) RecoverMediaUpscale(context.Context, string, string) (*model.Task, error) {
	return nil, nil
}
func (s *stubMediaCapabilitiesService) MediaUpscaleCapabilities(ctx context.Context) map[string]any {
	s.upscaleUsers = append(s.upscaleUsers, generation.CanonicalCallMeta(ctx).UserID)
	return map[string]any{"modes": []any{}, "cloudProcessing": true}
}
func (s *stubMediaCapabilitiesService) EstimateMediaUpscale(context.Context, string, topaz.Request) (map[string]any, error) {
	return map[string]any{}, nil
}
func (s *stubMediaCapabilitiesService) CreateMediaUpscale(context.Context, string, topaz.Request) (*model.Task, error) {
	return nil, nil
}
func (s *stubMediaCapabilitiesService) RecoverVideoSubtitleErase(context.Context, string, string) (*model.Task, error) {
	return nil, nil
}
func (s *stubMediaCapabilitiesService) VideoSubtitleEraseCapabilities(ctx context.Context) map[string]any {
	s.subtitleUsers = append(s.subtitleUsers, generation.CanonicalCallMeta(ctx).UserID)
	return map[string]any{"models": []any{}, "cloudProcessing": true}
}
func (s *stubMediaCapabilitiesService) EstimateVideoSubtitleErase(context.Context, string, generation.SubtitleEraseRequest) (map[string]any, error) {
	return map[string]any{"reservation": 1}, nil
}
func (s *stubMediaCapabilitiesService) CreateVideoSubtitleErase(context.Context, string, generation.SubtitleEraseRequest) (*model.Task, error) {
	return nil, nil
}

func TestMediaCapabilitiesHandlersBindCallMetaUserID(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc := &stubMediaCapabilitiesService{userID: "user-handler-42"}
	router := gin.New()
	router.Use(RuntimeDependenciesMiddleware(RuntimeDependencies{
		RequestCoordinator: &stubRequestCoordinator{allowed: true},
	}))
	api := router.Group("/api")
	registerMediaUpscaleRoutes(api, svc)
	registerVideoSubtitleEraseRoutes(api, svc)

	for _, path := range []string{"/api/media-upscale/capabilities", "/api/video-subtitle-erase/capabilities"} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%s", path, rec.Code, rec.Body.String())
		}
	}
	if len(svc.upscaleUsers) != 1 || svc.upscaleUsers[0] != "user-handler-42" {
		t.Fatalf("upscale capabilities UserIDs = %v, want [user-handler-42]", svc.upscaleUsers)
	}
	if len(svc.subtitleUsers) != 1 || svc.subtitleUsers[0] != "user-handler-42" {
		t.Fatalf("subtitle erase capabilities UserIDs = %v, want [user-handler-42]", svc.subtitleUsers)
	}

	// Verify POST /video-subtitle-erase/estimate also passes UserID when checking capabilities.
	req := httptest.NewRequest(http.MethodPost, "/api/video-subtitle-erase/estimate", strings.NewReader(`{"resourceId":"res-1","eraseType":"subtitle"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://127.0.0.1")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if len(svc.subtitleUsers) != 2 || svc.subtitleUsers[1] != "user-handler-42" {
		t.Fatalf("subtitle erase estimate capabilities UserIDs = %v, want second user-handler-42 (status=%d body=%s)", svc.subtitleUsers, rec.Code, rec.Body.String())
	}
}

type singleUpscaleGate struct{ used map[string]bool }

func (gate *singleUpscaleGate) AllowRequest(_ context.Context, key string, _ int, _ time.Duration) (bool, error) {
	allowed := !gate.used[key]
	gate.used[key] = true
	return allowed, nil
}

func (*singleUpscaleGate) RequestRetryAfter(context.Context, string, time.Duration) time.Duration {
	return 9 * time.Second
}

type countingUpscale struct {
	stubMediaCapabilitiesService
	orders int
}

func (s *countingUpscale) CreateMediaUpscale(context.Context, string, topaz.Request) (*model.Task, error) {
	s.orders++
	return &model.Task{ID: "only-order"}, nil
}

func TestUpscaleRejectsBeforeAdmissionWithoutChargingForEstimates(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc := &countingUpscale{stubMediaCapabilitiesService: stubMediaCapabilitiesService{userID: "test-user"}}
	router := gin.New()
	router.Use(RuntimeDependenciesMiddleware(RuntimeDependencies{
		RequestCoordinator: &singleUpscaleGate{used: map[string]bool{}},
	}))
	registerMediaUpscaleRoutes(router.Group("/api"), svc)
	request := func(action string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/media-upscale/"+action, strings.NewReader("{}")))
		return rec
	}
	for _, path := range []string{"estimate", "tasks"} {
		if rec := request(path); rec.Code != http.StatusOK {
			t.Fatalf("%s status %d: %s", path, rec.Code, rec.Body.String())
		}
	}
	rec := request("tasks")
	var response struct {
		Code    int
		Reason  string
		Details map[string]string
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if svc.orders != 1 || rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "9" ||
		response.Code != app.CodeRateLimited || response.Reason != "rate_limited" || response.Details["rejectedAt"] != "request_rate_limit" {
		t.Fatalf("orders=%d status=%d response=%s", svc.orders, rec.Code, rec.Body.String())
	}
}
