package generation

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/assistant"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/outbound"
)

type stubReviewReferenceStorage struct {
	enabled     bool
	enabledErr  error
	uploadedURL string
	uploadErr   error
	calls       int
	lastBytes   []byte
}

func (s *stubReviewReferenceStorage) Enabled() (bool, error) {
	return s.enabled, s.enabledErr
}

func (s *stubReviewReferenceStorage) Upload(_ context.Context, _, _ string) (string, error) {
	return "", errors.New("unexpected Upload call")
}

func (s *stubReviewReferenceStorage) UploadBytes(_ context.Context, data []byte) (string, error) {
	s.calls++
	s.lastBytes = append([]byte(nil), data...)
	if s.uploadErr != nil {
		return "", s.uploadErr
	}
	return s.uploadedURL, nil
}

func mediaReviewTestPNG(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func mediaReviewTestMP4() []byte {
	// Minimal ftyp box header recognized by detectMediaContentType as video/mp4.
	return []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0x00, 0x00, 0x02, 0x00, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'}
}

func mediaReviewTestWAV() []byte {
	// Minimal RIFF/WAVE header recognized by detectMediaContentType as audio/wav.
	return []byte{'R', 'I', 'F', 'F', 0x24, 0x00, 0x00, 0x00, 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ', 0x10, 0x00, 0x00, 0x00}
}

func TestReviewMediaOfficialBeefTVStagesAllModalitiesViaCOSAndNeverSendsBase64(t *testing.T) {
	cases := []struct {
		name     string
		mime     string
		kind     string
		payload  []byte
		checkURL func(t *testing.T, part map[string]any, wantURL string)
	}{
		{
			name:    "video",
			mime:    "video/mp4",
			kind:    "video",
			payload: mediaReviewTestMP4(),
			checkURL: func(t *testing.T, part map[string]any, wantURL string) {
				if part["type"] != "video_url" || part["video_url"].(map[string]any)["url"] != wantURL {
					t.Fatalf("unexpected video_url part: %#v", part)
				}
			},
		},
		{
			name:    "audio",
			mime:    "audio/wav",
			kind:    "audio",
			payload: mediaReviewTestWAV(),
			checkURL: func(t *testing.T, part map[string]any, wantURL string) {
				audio := part["input_audio"].(map[string]any)
				if part["type"] != "input_audio" || audio["data"] != wantURL || audio["format"] != "wav" {
					t.Fatalf("unexpected input_audio part: %#v", part)
				}
			},
		},
		{
			name:    "image",
			mime:    "image/png",
			kind:    "image",
			payload: mediaReviewTestPNG(t),
			checkURL: func(t *testing.T, part map[string]any, wantURL string) {
				if part["type"] != "image_url" || part["image_url"].(map[string]any)["url"] != wantURL {
					t.Fatalf("unexpected image_url part: %#v", part)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var (
				putBytes     []byte
				steps        []string
				cosSignedURL string
				customHeader string
			)
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
					steps = append(steps, "create")
					var req beeftv.UploadRequest
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						t.Error(err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if req.Kind != tc.kind || req.Bytes != int64(len(tc.payload)) {
						t.Errorf("upload request mismatch: %+v", req)
					}
					_ = json.NewEncoder(w).Encode(beeftv.UploadSession{
						UploadURL:       server.URL + "/cos-object",
						UploadMethod:    http.MethodPut,
						RequiredHeaders: map[string]string{"Content-Type": tc.mime},
						Ticket:          "ticket-" + tc.name,
					})
				case r.Method == http.MethodPut && r.URL.Path == "/cos-object":
					steps = append(steps, "put")
					putBytes, _ = io.ReadAll(r.Body)
					w.WriteHeader(http.StatusOK)
				case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
					steps = append(steps, "complete")
					sum := sha256.Sum256(tc.payload)
					cosSignedURL = server.URL + "/staged/" + tc.name + "?sig=1"
					_ = json.NewEncoder(w).Encode(beeftv.UploadedMedia{
						URL:    cosSignedURL,
						Kind:   tc.kind,
						Mime:   tc.mime,
						Bytes:  int64(len(tc.payload)),
						SHA256: hex.EncodeToString(sum[:]),
					})
				case r.Method == http.MethodPost && r.URL.Path == "/v1/chat/completions":
					steps = append(steps, "chat")
					customHeader = r.Header.Get("X-Test-Header")
					rawBody, _ := io.ReadAll(r.Body)
					if strings.Contains(string(rawBody), "data:") || strings.Contains(string(rawBody), base64.StdEncoding.EncodeToString(tc.payload)) {
						t.Errorf("official beeftv chat payload must not contain inline base64: %s", string(rawBody))
					}
					var body map[string]any
					if err := json.Unmarshal(rawBody, &body); err != nil {
						t.Error(err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if enableThinking, _ := body["enable_thinking"].(bool); !enableThinking {
						t.Errorf("official qwen3.8-omni-flash COS review must send enable_thinking=true, got %#v", body["enable_thinking"])
					}
					if budget, _ := body["thinking_budget"].(float64); budget != 1024 {
						t.Errorf("official qwen3.8-omni-flash COS review must send thinking_budget=1024, got %#v", body["thinking_budget"])
					}
					if tc.kind == "audio" {
						sysPrompt, _ := body["messages"].([]any)[0].(map[string]any)["content"].(string)
						if !strings.Contains(sysPrompt, "严禁编造或提及画面") {
							t.Errorf("audio review must carry pure-audio anti-hallucination prompt, got %q", sysPrompt)
						}
					}
					parts := body["messages"].([]any)[1].(map[string]any)["content"].([]any)
					tc.checkURL(t, parts[0].(map[string]any), cosSignedURL)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"id": "obs-" + tc.name,
						"choices": []any{map[string]any{
							"message":       map[string]string{"content": "verified via cos"},
							"finish_reason": "stop",
						}},
					})
				default:
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()

			provider := assistant.Provider{
				ChannelID:       beeftv.ChannelID,
				BaseURL:         server.URL + "/v1",
				APIKey:          "beeftv-key",
				Model:           "qwen3.8-omni-flash",
				Headers:         []outbound.OutboundHeader{{Name: "X-Test-Header", Value: "kept"}},
				InputModalities: []string{"video", "audio", "image"},
			}
			result, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
				MimeType:   tc.mime,
				Base64Data: base64.StdEncoding.EncodeToString(tc.payload),
				Question:   "检查素材",
			}, ReviewMediaOptions{AllowHTTPTest: true})
			if err != nil {
				t.Fatalf("ReviewMedia err = %v", err)
			}
			if result.Text != "verified via cos" || result.RequestID != "obs-"+tc.name {
				t.Fatalf("unexpected result: %+v", result)
			}
			if strings.Join(steps, ",") != "create,put,complete,chat" {
				t.Fatalf("unexpected call order: %v", steps)
			}
			if !bytes.Equal(putBytes, tc.payload) {
				t.Fatal("uploaded COS bytes did not match original clip bytes")
			}
			if customHeader != "kept" {
				t.Fatalf("expected custom header forwarded, got %q", customHeader)
			}
		})
	}
}

func TestReviewMediaOfficialBeefTVFailsClosedOnCOSUploadError(t *testing.T) {
	chatCalls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/chat/completions" {
			chatCalls++
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"storage unavailable"}`))
	}))
	defer server.Close()

	provider := assistant.Provider{
		ChannelID:       beeftv.ChannelID,
		BaseURL:         server.URL + "/v1",
		APIKey:          "beeftv-key",
		Model:           "qwen3.8-omni-flash",
		InputModalities: []string{"video", "audio", "image"},
	}
	_, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
		MimeType:   "video/mp4",
		Base64Data: base64.StdEncoding.EncodeToString(mediaReviewTestMP4()),
		Question:   "检查视频",
	}, ReviewMediaOptions{AllowHTTPTest: true})
	if !errors.Is(err, ErrMediaReviewUploadFailed) {
		t.Fatalf("expected ErrMediaReviewUploadFailed, got %v", err)
	}
	if chatCalls != 0 {
		t.Fatalf("COS upload failure must never fall back to /chat/completions, got %d calls", chatCalls)
	}
}

func TestReviewMediaBYOKUsesReferenceStorageForVideoAndImageAndKeepsAudioInline(t *testing.T) {
	var seenParts []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if _, hasEnable := body["enable_thinking"]; hasEnable {
			t.Errorf("non-Qwen BYOK model must not receive enable_thinking: %#v", body["enable_thinking"])
		}
		if _, hasBudget := body["thinking_budget"]; hasBudget {
			t.Errorf("non-Qwen BYOK model must not receive thinking_budget: %#v", body["thinking_budget"])
		}
		parts := body["messages"].([]any)[1].(map[string]any)["content"].([]any)
		seenParts = append(seenParts, parts[0].(map[string]any))
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": "byok-1",
			"choices": []any{map[string]any{
				"message":       map[string]string{"content": "ok"},
				"finish_reason": "stop",
			}},
		})
	}))
	defer server.Close()

	provider := assistant.Provider{
		ChannelID:       "custom-openai",
		BaseURL:         server.URL + "/v1",
		APIKey:          "custom-key",
		Model:           "omni-byok",
		InputModalities: []string{"video", "audio", "image"},
	}

	// 1. Enabled BYOK ReferenceStorage stages video and image to URL, while audio remains standard OpenAI raw base64.
	storage := &stubReviewReferenceStorage{enabled: true, uploadedURL: "https://r2.example.test/beeftv/references/abc"}
	if _, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
		MimeType:   "video/mp4",
		Base64Data: base64.StdEncoding.EncodeToString(mediaReviewTestMP4()),
		Question:   "检查视频",
	}, ReviewMediaOptions{ReferenceStorage: storage}); err != nil {
		t.Fatalf("BYOK video with ReferenceStorage err = %v", err)
	}
	if _, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
		MimeType:   "image/png",
		Base64Data: base64.StdEncoding.EncodeToString(mediaReviewTestPNG(t)),
		Question:   "检查图片",
	}, ReviewMediaOptions{ReferenceStorage: storage}); err != nil {
		t.Fatalf("BYOK image with ReferenceStorage err = %v", err)
	}
	wavB64 := base64.StdEncoding.EncodeToString(mediaReviewTestWAV())
	if _, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
		MimeType:   "audio/wav",
		Base64Data: wavB64,
		Question:   "检查音频",
	}, ReviewMediaOptions{ReferenceStorage: storage}); err != nil {
		t.Fatalf("BYOK audio with ReferenceStorage err = %v", err)
	}
	if storage.calls != 2 {
		t.Fatalf("expected 2 ReferenceStorage uploads (video + image), got %d", storage.calls)
	}
	if seenParts[0]["video_url"].(map[string]any)["url"] != storage.uploadedURL {
		t.Fatalf("expected video URL from ReferenceStorage, got %#v", seenParts[0])
	}
	if seenParts[1]["image_url"].(map[string]any)["url"] != storage.uploadedURL {
		t.Fatalf("expected image URL from ReferenceStorage, got %#v", seenParts[1])
	}
	if seenParts[2]["input_audio"].(map[string]any)["data"] != wavB64 {
		t.Fatalf("expected BYOK audio to stay raw base64, got %#v", seenParts[2])
	}

	// 2. Enabled BYOK ReferenceStorage upload error fails closed before calling /chat/completions.
	failingStorage := &stubReviewReferenceStorage{enabled: true, uploadErr: errors.New("r2 offline")}
	beforeCount := len(seenParts)
	_, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
		MimeType:   "video/mp4",
		Base64Data: base64.StdEncoding.EncodeToString(mediaReviewTestMP4()),
		Question:   "检查视频",
	}, ReviewMediaOptions{ReferenceStorage: failingStorage})
	if !errors.Is(err, ErrMediaReviewUploadFailed) || len(seenParts) != beforeCount {
		t.Fatalf("expected ErrMediaReviewUploadFailed with 0 completions, got err=%v calls=%d", err, len(seenParts)-beforeCount)
	}

	// 3. Disabled BYOK ReferenceStorage continues using inline base64.
	disabledStorage := &stubReviewReferenceStorage{enabled: false}
	mp4B64 := base64.StdEncoding.EncodeToString(mediaReviewTestMP4())
	if _, err := ReviewMedia(context.Background(), provider, ReviewMediaInput{
		MimeType:   "video/mp4",
		Base64Data: mp4B64,
		Question:   "检查视频",
	}, ReviewMediaOptions{ReferenceStorage: disabledStorage}); err != nil {
		t.Fatalf("BYOK video without ReferenceStorage err = %v", err)
	}
	if seenParts[len(seenParts)-1]["video_url"].(map[string]any)["url"] != "data:video/mp4;base64,"+mp4B64 {
		t.Fatalf("expected inline base64 when ReferenceStorage is disabled, got %#v", seenParts[len(seenParts)-1])
	}
}
