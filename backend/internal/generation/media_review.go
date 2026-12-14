package generation

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"infinite-canvas/backend/internal/assistant"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/modelcatalog"
)

const (
	mediaReviewUploadTimeout    = 90 * time.Second
	mediaReviewInferenceTimeout = 75 * time.Second
	mediaReviewMaxTextBytes     = 64000
)

var (
	ErrMediaReviewInvalidMedia = errors.New("media_review_requires_media")
	ErrMediaReviewUnsupported  = errors.New("media_review_unavailable")
	ErrMediaReviewUploadFailed = errors.New("media_review_upload_failed")
	ErrMediaReviewFailed       = errors.New("media_review_failed")
	ErrMediaReviewIncomplete   = errors.New("media_review_incomplete")
)

type ReviewMediaInput struct {
	MimeType   string
	Base64Data string
	Question   string
}

type ReviewMediaOptions struct {
	ReferenceStorage ReferenceStoragePort
	// AllowHTTPTest permits loopback http:// upload/completion targets in unit tests only.
	AllowHTTPTest bool
}

type ReviewMediaResult struct {
	Model     string
	RequestID string
	Text      string
	Usage     json.RawMessage
}

func isManagedBeefTVReviewProvider(provider assistant.Provider) bool {
	return beeftv.IsManagedChannel(strings.ToLower(strings.TrimSpace(provider.ChannelID)), "", "") ||
		beeftv.IsManagedBaseURL(provider.BaseURL)
}

func stageManagedBeefTVReviewMedia(
	ctx context.Context,
	provider assistant.Provider,
	modality, mimeType, base64Data string,
	allowHTTPTest bool,
) (string, error) {
	uploadCtx, cancel := context.WithTimeout(ctx, mediaReviewUploadTimeout)
	defer cancel()
	client := &beeftv.MediaClient{
		BaseURL:       provider.BaseURL,
		APIKey:        provider.APIKey,
		AllowHTTPTest: allowHTTPTest,
	}
	if len(provider.Headers) > 0 {
		client.Headers = make(http.Header, len(provider.Headers))
		for _, h := range provider.Headers {
			if strings.EqualFold(strings.TrimSpace(h.Name), beeftv.TeamIDHeader) {
				client.TeamID = strings.TrimSpace(h.Value)
				continue
			}
			client.Headers.Add(h.Name, h.Value)
		}
	}
	trimmedMime := strings.TrimSpace(mimeType)
	link, err := client.UploadReference(beeftv.WithUploadTarget(uploadCtx, modality, 1), beeftv.LocalMediaReference{
		MediaReference: beeftv.MediaReference{Kind: modality, Role: "media_review"},
		DataURL:        "data:" + trimmedMime + ";base64," + base64Data,
		MIME:           trimmedMime,
	})
	if err != nil || strings.TrimSpace(link) == "" {
		return "", ErrMediaReviewUploadFailed
	}
	return link, nil
}

func stageBYOKReviewMedia(
	ctx context.Context,
	storage ReferenceStoragePort,
	modality, base64Data string,
) (string, bool, error) {
	// Standard OpenAI BYOK input_audio expects raw base64 rather than HTTPS URLs,
	// whereas video_url and image_url universally support public HTTPS URLs when
	// the user has enabled reference object storage.
	if storage == nil || (modality != "video" && modality != "image") {
		return "", false, nil
	}
	enabled, err := storage.Enabled()
	if err != nil {
		return "", false, ErrMediaReviewUploadFailed
	}
	if !enabled {
		return "", false, nil
	}
	uploader, ok := storage.(referenceBytesUploader)
	if !ok {
		return "", false, nil
	}
	rawBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(base64Data))
	if err != nil || len(rawBytes) == 0 {
		return "", false, ErrMediaReviewInvalidMedia
	}
	uploadCtx, cancel := context.WithTimeout(ctx, mediaReviewUploadTimeout)
	defer cancel()
	link, err := uploader.UploadBytes(uploadCtx, rawBytes)
	if err != nil || strings.TrimSpace(link) == "" {
		return "", false, ErrMediaReviewUploadFailed
	}
	return link, true, nil
}

// ReviewMedia stages bounded media clips via object storage when appropriate
// (always via managed COS upload for official BeefTV channels, never falling
// back to multi-MB inline base64 through signaling hosts; optionally via user
// reference storage for BYOK video/image clips) and performs one isolated
// chat-completion observation call.
func ReviewMedia(
	ctx context.Context,
	provider assistant.Provider,
	input ReviewMediaInput,
	opts ReviewMediaOptions,
) (ReviewMediaResult, error) {
	modality := modelcatalog.MediaReviewModalityForMime(input.MimeType)
	base64Data := strings.TrimSpace(input.Base64Data)
	if modality == "" || base64Data == "" {
		return ReviewMediaResult{}, ErrMediaReviewInvalidMedia
	}
	if len(provider.InputModalities) > 0 && !modelcatalog.ProviderSupportsMediaModality(provider, modality) {
		return ReviewMediaResult{}, ErrMediaReviewUnsupported
	}

	var (
		body map[string]any
		ok   bool
	)
	if isManagedBeefTVReviewProvider(provider) {
		mediaURL, err := stageManagedBeefTVReviewMedia(ctx, provider, modality, input.MimeType, base64Data, opts.AllowHTTPTest)
		if err != nil {
			return ReviewMediaResult{}, err
		}
		body, ok = modelcatalog.BuildMediaReviewURLRequest(provider, input.MimeType, mediaURL, input.Question)
		if !ok {
			return ReviewMediaResult{}, ErrMediaReviewUploadFailed
		}
	} else {
		mediaURL, staged, err := stageBYOKReviewMedia(ctx, opts.ReferenceStorage, modality, base64Data)
		if err != nil {
			return ReviewMediaResult{}, err
		}
		if staged {
			body, ok = modelcatalog.BuildMediaReviewURLRequest(provider, input.MimeType, mediaURL, input.Question)
			if !ok {
				return ReviewMediaResult{}, ErrMediaReviewUploadFailed
			}
		} else {
			body, ok = modelcatalog.BuildMediaReviewRequest(provider, input.MimeType, base64Data, input.Question)
			if !ok {
				return ReviewMediaResult{}, ErrMediaReviewInvalidMedia
			}
		}
	}

	inferCtx, cancel := context.WithTimeout(ctx, mediaReviewInferenceTimeout)
	defer cancel()
	var response struct {
		ID        string          `json:"id"`
		RequestID string          `json:"request_id"`
		Model     string          `json:"model"`
		Usage     json.RawMessage `json:"usage"`
		Choices   []struct {
			Message      struct{ Content string `json:"content"` } `json:"message"`
			FinishReason string                                     `json:"finish_reason"`
		} `json:"choices"`
	}
	cfg := Config{
		BaseURL: provider.BaseURL,
		APIKey:  provider.APIKey,
		Model:   provider.Model,
		Headers: provider.Headers,
	}
	if err := PostJSON(inferCtx, cfg, "/chat/completions", body, &response); err != nil {
		return ReviewMediaResult{}, ErrMediaReviewFailed
	}
	if len(response.Choices) != 1 ||
		strings.TrimSpace(response.Choices[0].Message.Content) == "" ||
		response.Choices[0].FinishReason != "stop" ||
		len(response.Choices[0].Message.Content) > mediaReviewMaxTextBytes {
		return ReviewMediaResult{}, ErrMediaReviewIncomplete
	}
	return ReviewMediaResult{
		Model:     provider.Model,
		RequestID: cmp.Or(response.RequestID, response.ID),
		Text:      response.Choices[0].Message.Content,
		Usage:     response.Usage,
	}, nil
}
