package generation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"infinite-canvas/backend/internal/beeftv"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func CompleteBeefTVSeedanceUpload(ctx context.Context, config Config, session BeefTVSeedanceUploadSession, data []byte) (BeefTVSeedanceUploadComplete, error) {
	uploaded, err := managedMediaClient(ctx, config).CompleteUpload(ctx, session, data, "参考素材")
	if err != nil {
		return uploaded, referenceMediaUploadError(ctx, err)
	}
	return uploaded, nil
}

func PutBeefTVSeedanceBytes(ctx context.Context, session BeefTVSeedanceUploadSession, data []byte) error {
	client := managedMediaClient(ctx, Config{})
	var dispatched bool
	var phase string
	observe := client.StorageObserve
	client.StorageObserve = func(value beeftv.UploadObservation) {
		dispatched, phase = value.Dispatched, value.Phase
		if observe != nil {
			observe(value)
		}
	}
	err := client.PutUploadBytes(ctx, session, data)
	if err != nil {
		upload := referenceUploadError(referenceUploadStage(ctx, "put"), legacyMediaError(err))
		upload.Dispatched, upload.TransportPhase = dispatched, phase
		return upload
	}
	return nil
}

func ValidateBeefTVSeedanceSecureURL(ctx context.Context, raw string) error {
	runtime, _ := RuntimeFromContext(ctx)
	return (&beeftv.MediaClient{AllowHTTPTest: runtime.Endpoints.BeefTVVideoBaseURL != ""}).ValidateUploadURL(ctx, raw)
}

func completeBeefTVSeedanceMultipart(ctx context.Context, config Config, session BeefTVSeedanceUploadSession, data []byte) (BeefTVSeedanceUploadComplete, error) {
	return CompleteBeefTVSeedanceUpload(ctx, config, session, data)
}
func retrySeedanceUpload(ctx context.Context, err error, _ bool) bool {
	return ctx.Err() == nil && beeftv.RetryUploadError(err)
}

func TestPrepareBeefTVVideoReferencesSkipsTextAndAudioTasks(t *testing.T) {
	cfg := Config{
		BaseURL:       "https://beeftv.app/v1",
		APIKey:        "test-key",
		Model:         "claude-fable-5",
		CredentialRef: beeftv.CredentialRef,
	}
	for _, mode := range []string{"text", "audio"} {
		input := Input{
			Mode:            mode,
			Config:          cfg,
			ReferenceImages: []Media{{DataURL: "data:image/png;base64,aGVsbG8=", MimeType: "image/png"}},
		}
		err := PrepareBeefTVVideoReferences(context.Background(), cfg, &input, func(string, Media) ([]byte, string, bool, error) {
			return nil, "", false, errors.New("must not read or preupload reference media for non-video mode")
		})
		if err != nil {
			t.Fatalf("mode %q: unexpected error: %v", mode, err)
		}
		if input.ReferenceImages[0].DataURL == "" {
			t.Fatalf("mode %q: cleared inline DataURL", mode)
		}
	}
}

func TestPrepareBeefTVVideoReferencesUploadsManagedTextVideoAndAudioOnly(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")

	var mu sync.Mutex
	var uploadedKinds []string
	sessions := map[string]beeftv.UploadRequest{}
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			var req beeftv.UploadRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			uploadedKinds = append(uploadedKinds, req.Kind)
			index := len(uploadedKinds)
			ticket := fmt.Sprintf("ticket-%d", index)
			sessions[ticket] = req
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ticket":           ticket,
				"upload_url":       fmt.Sprintf("%s/cos/%s-%d", srvURL, req.Kind, index),
				"upload_method":    http.MethodPut,
				"required_headers": map[string]string{"Content-Type": req.Mime},
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/cos/"):
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			var body struct {
				Ticket string `json:"ticket"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			req := sessions[body.Ticket]
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"url":    fmt.Sprintf("%s/done/%s.bin", srvURL, body.Ticket),
				"kind":   req.Kind,
				"mime":   req.Mime,
				"bytes":  req.Bytes,
				"sha256": req.SHA256,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	clip := upscaleClip(t, 64, 48, false)
	clipPath := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(clipPath, clip, 0o600); err != nil {
		t.Fatal(err)
	}
	wav := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x40\x1f\x00\x00\x80\x3e\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
	wavPath := filepath.Join(t.TempDir(), "clip.wav")
	if err := os.WriteFile(wavPath, wav, 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := Config{
		BaseURL:       srv.URL + "/v1",
		APIKey:        "test-key",
		Model:         "wand-vega-vl-1.0-pro",
		InterfaceType: "chat-completion",
		CredentialRef: beeftv.CredentialRef,
	}
	input := Input{
		Mode:            "text",
		Config:          cfg,
		ReferenceImages: []Media{{DataURL: "data:image/png;base64,aGVsbG8=", MimeType: "image/png"}},
		ReferenceVideos: []Media{
			{StorageKey: "resource:vid-1", MimeType: "video/mp4"},
			{URL: "https://cdn.example.com/public-clip.mp4", MimeType: "video/mp4"},
		},
		ReferenceAudios: []Media{{StorageKey: "resource:aud-1", MimeType: "audio/wav"}},
	}

	basePolicy := MediaHydrationPolicyFor(context.Background(), input)
	if mediaPolicyForKind(context.Background(), input, "image", basePolicy).KeepLocal {
		t.Fatal("managed text image reference must not force KeepLocal")
	}
	if !mediaPolicyForKind(context.Background(), input, "video", basePolicy).KeepLocal {
		t.Fatal("managed text video reference must keep local bytes for COS upload")
	}
	if !mediaPolicyForKind(context.Background(), input, "audio", basePolicy).KeepLocal {
		t.Fatal("managed text audio reference must keep local bytes for COS upload")
	}

	rt := taskRuntime(func(r *Runtime) {
		r.Endpoints.BeefTVVideoBaseURL = srv.URL
		r.Call.UserID = "user-1"
		r.Resources = multiFileResources{
			files: map[string]struct {
				path string
				mime string
				size int64
			}{
				"vid-1": {path: clipPath, mime: "video/mp4", size: int64(len(clip))},
				"aud-1": {path: wavPath, mime: "audio/wav", size: int64(len(wav))},
			},
		}
	})
	if err := PrepareBeefTVVideoReferences(WithRuntime(context.Background(), rt), cfg, &input, nil); err != nil {
		t.Fatalf("PrepareBeefTVVideoReferences failed: %v", err)
	}
	if input.ReferenceImages[0].DataURL == "" || input.ReferenceImages[0].URL != "" {
		t.Fatalf("managed text image must remain inline: %+v", input.ReferenceImages[0])
	}
	if !strings.HasPrefix(input.ReferenceVideos[0].URL, srvURL+"/done/") || input.ReferenceVideos[0].StorageKey != "" || input.ReferenceVideos[0].DataURL != "" {
		t.Fatalf("managed text video was not rewritten to uploaded URL: %+v", input.ReferenceVideos[0])
	}
	if input.ReferenceVideos[1].URL != "https://cdn.example.com/public-clip.mp4" {
		t.Fatalf("managed text public HTTPS video URL should pass through untouched: %+v", input.ReferenceVideos[1])
	}
	if !strings.HasPrefix(input.ReferenceAudios[0].URL, srvURL+"/done/") || input.ReferenceAudios[0].StorageKey != "" || input.ReferenceAudios[0].DataURL != "" {
		t.Fatalf("managed text audio was not rewritten to uploaded URL: %+v", input.ReferenceAudios[0])
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(uploadedKinds, ",") != "video,audio" {
		t.Fatalf("uploadedKinds = %v, want [video audio]", uploadedKinds)
	}
}

type multiFileResources struct {
	fileUpscaleResources
	files map[string]struct {
		path string
		mime string
		size int64
	}
}

func (m multiFileResources) Open(_ string, id string) (ResourceInfo, io.ReadCloser, error) {
	entry, ok := m.files[id]
	if !ok {
		return ResourceInfo{}, nil, os.ErrNotExist
	}
	f, err := os.Open(entry.path)
	if err != nil {
		return ResourceInfo{}, nil, err
	}
	return ResourceInfo{ID: id, Status: "ready", MimeType: entry.mime, Size: entry.size}, f, nil
}
