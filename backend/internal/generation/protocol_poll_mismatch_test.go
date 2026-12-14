package generation

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/protocol"
)

func TestProtocolPollMismatchFailsFastOnUnrecognizedHTTP200(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/external/v1/image/task/create":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_id": "img_demo_1",
				"status":  "pending",
			})
		case "/api/external/v1/image/task/status":
			polls.Add(1)
			// 上游返回了嵌套在 task 里的状态和结果，但自定义插件写错路径（指向 response.data.status）。
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task": map[string]any{
					"state":     "completed",
					"image_url": "https://secret.example.com/private?token=secret-value",
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	manifest := []byte(`{
		"apiVersion": "beeftv.plugin/v2",
		"id": "custom-mismatch-test",
		"name": "Mismatch Test",
		"version": "1.0.0",
		"permissions": ["generation.run"],
		"contributes": {
			"providers": [{
				"id": "custom-mismatch-test",
				"label": "Mismatch Test",
				"capabilities": ["image"],
				"scopes": ["user.custom-channel"],
				"baseUrl": "` + srv.URL + `",
				"auth": {"type": "bearer", "field": "apiKey"},
				"create": {
					"method": "POST",
					"path": "/api/external/v1/image/task/create",
					"originPath": true,
					"body": {"model": {"$ref": "request.model"}, "prompt": {"$ref": "request.prompt"}}
				},
				"poll": {
					"method": "POST",
					"path": "/api/external/v1/image/task/status",
					"originPath": true,
					"body": {"task_id": {"$ref": "taskId"}}
				},
				"response": {
					"taskId": {"$ref": "response.task_id"},
					"status": {"$ref": "response.data.status"},
					"images": {"$ref": "response.data.images"}
				}
			}]
		}
	}`)
	adapter, err := protocol.LoadInstalledPlugin(manifest)
	if err != nil {
		t.Fatalf("LoadInstalledPlugin: %v", err)
	}

	policy := VideoPollPolicy{
		InitialDelay:          time.Millisecond,
		Interval:              time.Millisecond,
		MaxMalformedResponses: 3,
		RetryTransient:        true,
		Sleep:                 func(context.Context, time.Duration) error { return nil },
	}
	_, err = RunProtocolAdapterTaskWithPolicy(context.Background(), Input{
		Mode:   "image",
		Prompt: "a red apple",
		Config: Config{BaseURL: srv.URL, APIKey: "sk-test", Model: "demo-img", InterfaceType: "custom-mismatch-test"},
	}, adapter, policy)
	if err == nil {
		t.Fatal("expected mismatch poll error, got nil")
	}
	var mismatch ProtocolPollMismatchError
	if !errors.As(err, &mismatch) {
		t.Fatalf("expected ProtocolPollMismatchError, got %T: %v", err, err)
	}
	if got := polls.Load(); got != 3 {
		t.Fatalf("expected fast fail at 3 polls, got %d", got)
	}
	msg := PersistableTaskFailureMessage(err)
	if !strings.Contains(msg, "task{image_url, state}") {
		t.Fatalf("expected JSON key outline in failure message, got %q", msg)
	}
	if strings.Contains(msg, "secret-value") || strings.Contains(msg, "secret.example.com") {
		t.Fatalf("failure message must not leak field values: %q", msg)
	}
}

func TestProtocolPollMismatchFailsFastOnUnclaimedHTTP200BusinessError(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/create":
			_ = json.NewEncoder(w).Encode(map[string]any{"task_id": "img_demo_2", "status": "pending"})
		case "/status":
			polls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "code": 4001, "msg": "缺少有效的 task_id 参数"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 即使插件在 status 里写了兜底 "pending"，未声明 errorPaths 时收到 HTTP 200 success:false 也应快速熔断。
	manifest := []byte(`{
		"apiVersion": "beeftv.plugin/v2",
		"id": "custom-bizerr-test",
		"name": "BizErr Test",
		"version": "1.0.0",
		"permissions": ["generation.run"],
		"contributes": {
			"providers": [{
				"id": "custom-bizerr-test",
				"label": "BizErr Test",
				"capabilities": ["image"],
				"scopes": ["user.custom-channel"],
				"baseUrl": "` + srv.URL + `",
				"auth": {"type": "bearer", "field": "apiKey"},
				"create": {"method": "POST", "path": "/create", "originPath": true, "body": {"prompt": {"$ref": "request.prompt"}}},
				"poll": {"method": "POST", "path": "/status", "originPath": true, "body": {"task_id": {"$ref": "taskId"}}},
				"response": {
					"taskId": {"$ref": "response.task_id"},
					"status": {"$coalesce": [{"$ref": "response.data.status"}, "pending"]},
					"images": {"$ref": "response.data.images"}
				}
			}]
		}
	}`)
	adapter, err := protocol.LoadInstalledPlugin(manifest)
	if err != nil {
		t.Fatalf("LoadInstalledPlugin: %v", err)
	}
	policy := VideoPollPolicy{
		InitialDelay:          time.Millisecond,
		Interval:              time.Millisecond,
		MaxMalformedResponses: 3,
		RetryTransient:        true,
		Sleep:                 func(context.Context, time.Duration) error { return nil },
	}
	_, err = RunProtocolAdapterTaskWithPolicy(context.Background(), Input{
		Mode:   "image",
		Prompt: "a blue bird",
		Config: Config{BaseURL: srv.URL, APIKey: "sk-test", Model: "demo-img", InterfaceType: "custom-bizerr-test"},
	}, adapter, policy)
	if err == nil {
		t.Fatal("expected unclaimed business error to fail fast")
	}
	if got := polls.Load(); got != 3 {
		t.Fatalf("expected 3 polls before abort, got %d", got)
	}
	msg := PersistableTaskFailureMessage(err)
	if !strings.Contains(msg, "4001") || !strings.Contains(msg, "缺少有效的 task_id 参数") {
		t.Fatalf("expected upstream business error detail in message, got %q", msg)
	}
}

func TestProtocolPollAllowsCustomNonZeroCodeWhenStatusMatched(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var polls atomic.Int32
	// 1x1 valid PNG
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00,
		0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/create":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "data": map[string]any{"task_id": "img_ok_1", "status": "pending"}})
		case "/status":
			w.Header().Set("Content-Type", "application/json")
			if polls.Add(1) < 4 {
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "data": map[string]any{"task_id": "img_ok_1", "status": "pending"}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "data": map[string]any{"task_id": "img_ok_1", "status": "completed", "url": srv.URL + "/result.png"}})
		case "/result.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	manifest := []byte(`{
		"apiVersion": "beeftv.plugin/v2",
		"id": "custom-code1-ok",
		"name": "Code 1 OK",
		"version": "1.0.0",
		"permissions": ["generation.run"],
		"contributes": {
			"providers": [{
				"id": "custom-code1-ok",
				"label": "Code 1 OK",
				"capabilities": ["image"],
				"scopes": ["user.custom-channel"],
				"baseUrl": "` + srv.URL + `",
				"auth": {"type": "bearer", "field": "apiKey"},
				"create": {"method": "POST", "path": "/create", "originPath": true, "body": {"prompt": {"$ref": "request.prompt"}}},
				"poll": {"method": "POST", "path": "/status", "originPath": true, "body": {"task_id": {"$ref": "taskId"}}},
				"response": {
					"taskId": {"$ref": "response.data.task_id"},
					"status": {"$ref": "response.data.status"},
					"images": {"$ref": "response.data.url"}
				}
			}]
		}
	}`)
	adapter, err := protocol.LoadInstalledPlugin(manifest)
	if err != nil {
		t.Fatalf("LoadInstalledPlugin: %v", err)
	}
	policy := VideoPollPolicy{
		InitialDelay:          time.Millisecond,
		Interval:              time.Millisecond,
		MaxMalformedResponses: 3,
		RetryTransient:        true,
		Sleep:                 func(context.Context, time.Duration) error { return nil },
	}
	res, err := RunProtocolAdapterTaskWithPolicy(context.Background(), Input{
		Mode:   "image",
		Prompt: "a mountain",
		Config: Config{BaseURL: srv.URL, APIKey: "sk-test", Model: "demo-img", InterfaceType: "custom-code1-ok"},
	}, adapter, policy)
	if err != nil {
		t.Fatalf("expected code=1 with matched status to succeed, got %v", err)
	}
	if res == nil {
		t.Fatal("expected non-nil image result")
	}
}

func TestEnrichAPICallLogPreservesHTTP200BusinessFailureDetails(t *testing.T) {
	body := []byte(`{"success":false,"code":"TASK_QUERY_INVALID","msg":"请提供 task_id，不要传空对象 Bearer sk-secret-123"}`)
	entry := model.ApiCallLog{
		Status:      model.ApiCallStatusFailed,
		StatusCode:  http.StatusOK,
		RequestKind: "poll",
		Capability:  "image",
		Path:        "/api/external/v1/image/task/status",
	}
	EnrichAPICallLog(&entry, body)
	if entry.ErrorCode != "TASK_QUERY_INVALID" {
		t.Fatalf("expected preserved business ErrorCode, got %q", entry.ErrorCode)
	}
	if !strings.Contains(entry.Error, "请提供 task_id") {
		t.Fatalf("expected preserved business error message, got %q", entry.Error)
	}
	if strings.Contains(entry.Error, "sk-secret-123") {
		t.Fatalf("expected secret redacted from business error message, got %q", entry.Error)
	}

	// 只有非零 code 没有 message 时，也应保留 code 而不是覆盖成 unknown。
	codeOnly := []byte(`{"code":10005,"data":{}}`)
	entry2 := model.ApiCallLog{
		Status:      model.ApiCallStatusFailed,
		StatusCode:  http.StatusOK,
		RequestKind: "poll",
		Capability:  "image",
		Path:        "/api/external/v1/image/task/status",
	}
	EnrichAPICallLog(&entry2, codeOnly)
	if entry2.ErrorCode != "10005" {
		t.Fatalf("expected ErrorCode=10005, got %q", entry2.ErrorCode)
	}
	if !strings.Contains(entry2.Error, "10005") {
		t.Fatalf("expected code=10005 summary, got %q", entry2.Error)
	}

	// 若上游异常把密钥或敏感串塞进 code 字段，绝不能绕过 sanitizeProviderCode 原样回写。
	secretCode := []byte(`{"code":"sk-live-secret-token-999","data":{}}`)
	entry3 := model.ApiCallLog{
		Status:      model.ApiCallStatusFailed,
		StatusCode:  http.StatusOK,
		RequestKind: "poll",
		Capability:  "image",
		Path:        "/api/external/v1/image/task/status",
	}
	EnrichAPICallLog(&entry3, secretCode)
	if strings.Contains(entry3.ErrorCode, "sk-live-secret") || strings.Contains(entry3.Error, "sk-live-secret") {
		t.Fatalf("secret in code field leaked: code=%q err=%q", entry3.ErrorCode, entry3.Error)
	}
}

func TestProtocolPollAllowsNonZeroCodeWithNumericSwitchState(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var polls atomic.Int32
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00,
		0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/create":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "task": map[string]any{"task_id": "img_num_1", "state": 0}})
		case "/status":
			w.Header().Set("Content-Type", "application/json")
			if polls.Add(1) < 4 {
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "task": map[string]any{"task_id": "img_num_1", "state": 0}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "task": map[string]any{"task_id": "img_num_1", "state": 2, "url": srv.URL + "/ok.png"}})
		case "/ok.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 未声明 errorPaths/successCodes，但用 $switch 显式把数字状态 0/2 映射为 pending/succeeded，不应被误杀。
	manifest := []byte(`{
		"apiVersion": "beeftv.plugin/v3",
		"id": "custom-num-state",
		"name": "Numeric State",
		"version": "1.0.0",
		"permissions": ["generation.run"],
		"contributes": {
			"providers": [{
				"id": "custom-num-state",
				"label": "Numeric State",
				"capabilities": ["image"],
				"scopes": ["user.custom-channel"],
				"baseUrl": "` + srv.URL + `",
				"auth": {"type": "bearer", "field": "apiKey"},
				"create": {"method": "POST", "path": "/create", "originPath": true, "body": {"prompt": {"$ref": "request.prompt"}}},
				"poll": {"method": "POST", "path": "/status", "originPath": true, "body": {"task_id": {"$ref": "taskId"}}},
				"response": {
					"taskId": {"$ref": "response.task.task_id"},
					"status": {
						"$switch": {
							"cases": [
								{"when": {"$eq": [{"$ref": "response.task.state"}, 0]}, "then": "pending"},
								{"when": {"$eq": [{"$ref": "response.task.state"}, 2]}, "then": "succeeded"}
							]
						}
					},
					"images": {"$ref": "response.task.url"}
				}
			}]
		}
	}`)
	adapter, err := protocol.LoadInstalledPlugin(manifest)
	if err != nil {
		t.Fatalf("LoadInstalledPlugin: %v", err)
	}
	policy := VideoPollPolicy{
		InitialDelay:          time.Millisecond,
		Interval:              time.Millisecond,
		MaxMalformedResponses: 3,
		RetryTransient:        true,
		Sleep:                 func(context.Context, time.Duration) error { return nil },
	}
	res, err := RunProtocolAdapterTaskWithPolicy(context.Background(), Input{
		Mode:   "image",
		Prompt: "a forest",
		Config: Config{BaseURL: srv.URL, APIKey: "sk-test", Model: "demo-img", InterfaceType: "custom-num-state"},
	}, adapter, policy)
	if err != nil {
		t.Fatalf("expected non-zero code with numeric $switch state to succeed, got %v", err)
	}
	if res == nil {
		t.Fatal("expected image result")
	}
}
