package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/protocol"
	"testing"
)

type memoryManagedState struct {
	sent bool
}

func (m *memoryManagedState) Sent(context.Context) (bool, error) { return m.sent, nil }
func (m *memoryManagedState) Begin(*http.Request) (bool, error) {
	already := m.sent
	m.sent = true
	return already, nil
}

func TestExecuteManagedMediaUserConcurrencyLimitIsExplicitRejectionNotSubmissionUnknown(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	var posts, gets int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_protocol": beeftv.MediaDiscovery{
					Version:              beeftv.MediaProtocolVersion,
					SupportedMediaTypes:  []string{"image"},
					TaskSubmitURL:        "/v1/media/tasks",
					TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
					UploadsURL:           "/v1/media/uploads",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			posts++
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "600")
			w.Header().Set("X-BeefAPI-Limit-Scope", "relay-user")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"code":"user_concurrency_limit_reached","category":"rate_limit","message":"当前账号最多允许 50 个并发请求，请稍后重试"}}`))
		case r.Method == http.MethodGet:
			gets++
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	state := &memoryManagedState{}
	ctx := WithRuntime(context.Background(), Runtime{
		ManagedMedia: state,
		Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
	})
	client := &beeftv.MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "test-key",
		State:         state,
		AllowHTTPTest: true,
	}
	req := beeftv.MediaRequest{
		TaskRef:   "ref-concurrency-exhausted",
		MediaType: "image",
		Model:     "test-image-model",
		Operation: "generate",
	}
	req.Input.Prompt = "高并发退回测试"

	_, err := executeManagedMedia(ctx, client, req, nil)
	if err == nil {
		t.Fatal("expected user concurrency limit error")
	}
	var unknown SubmissionUnknownError
	if errors.As(err, &unknown) {
		t.Fatalf("user_concurrency_limit_reached must not wrap in SubmissionUnknownError: %v", err)
	}
	if !beeftv.IsUserConcurrencyLimitError(err) {
		t.Fatalf("expected IsUserConcurrencyLimitError, got %v", err)
	}
	if posts != 1 || gets != 0 {
		t.Fatalf("posts=%d gets=%d, want 1/0 (immediate return when Retry-After exceeds maxWait, zero GET polls)", posts, gets)
	}
	info := RouteFailureInfo(err)
	if !info.ExplicitRejection || info.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("RouteFailureInfo = %+v, want ExplicitRejection=true StatusCode=429", info)
	}

	// Contrast: a bare 429 without explicit user concurrency signal is NOT an explicit rejection.
	bare429 := &beeftv.MediaHTTPError{StatusCode: http.StatusTooManyRequests, Body: `{"error":{"message":"rate limited"}}`}
	bareInfo := RouteFailureInfo(bare429)
	if bareInfo.ExplicitRejection {
		t.Fatalf("bare 429 must not be marked ExplicitRejection: %+v", bareInfo)
	}
}

func TestThirdPartyOpenAIEditPreservesMultipartBytes(t *testing.T) {
	data := []byte("original image bytes")
	spec := protocol.RequestSpec{Path: "/v1/images/edits", ContentType: "multipart/form-data", Body: map[string]any{"model": "gpt-image-2", "response_format": "b64_json"}, Files: []protocol.RequestFilePart{{Name: "image", Filename: "source.png", Reference: protocol.MediaReference{DataURL: DataURL("image/png", data)}}}}
	body, contentType, err := ProtocolRequestBody(context.Background(), Config{BaseURL: "https://third-party.example", InterfaceType: "openai-image", Model: "gpt-image-2"}, spec)
	if err != nil {
		t.Fatal(err)
	}
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		t.Fatal(err)
	}
	reader := multipart.NewReader(body, params["boundary"])
	found := false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		value, _ := io.ReadAll(part)
		if part.FormName() == "image" {
			found = true
			if !bytes.Equal(value, data) || part.FileName() != "source.png" {
				t.Fatal("third-party multipart changed")
			}
		}
		if part.FormName() == "response_format" && string(value) != "b64_json" {
			t.Fatal("third-party response format changed")
		}
	}
	if !found {
		t.Fatal("third-party source file missing")
	}
}
