package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/outbound"
	"infinite-canvas/backend/internal/protocol"
)

const (
	HTTPTimeout                      = 5 * time.Minute
	VideoPollTimeout                 = time.Hour
	MaxResponseBytes           int64 = 64 << 20
	VideoJSONRequestLimitBytes int64 = 64 << 20
	ResourceURLTTL                   = 4 * time.Hour
)

// StreamReadIdleTimeout bounds how long a streaming HTTP response body may
// remain silent between chunks after response headers arrive.
var StreamReadIdleTimeout = 90 * time.Second

var ErrVideoJSONRequestTooLarge = errors.New("video request body exceeds the 64 MiB request limit; use public media URLs instead of inline base64")

var errUpstreamReadIdle = errors.New("upstream_stream_idle_timeout")

type UpstreamStreamIdleTimeoutError struct {
	IdleTimeout time.Duration
}

func (e UpstreamStreamIdleTimeoutError) Error() string {
	return fmt.Sprintf("upstream_stream_idle_timeout: 上游流式响应超过 %s 未返回数据", e.IdleTimeout.Round(time.Millisecond))
}

func (e UpstreamStreamIdleTimeoutError) Unwrap() error {
	return errUpstreamReadIdle
}

type submissionKeyContext struct{}
type binaryNoRedirectContext struct{}
type providerDownloadContext struct{}
type streamReadIdleTimeoutContext struct{}

func streamReadIdleTimeout(ctx context.Context) time.Duration {
	if timeout, ok := ctx.Value(streamReadIdleTimeoutContext{}).(time.Duration); ok && timeout > 0 {
		return timeout
	}
	return StreamReadIdleTimeout
}

func WithSubmissionKey(ctx context.Context, key string) context.Context {
	key = strings.TrimSpace(key)
	if key == "" {
		return ctx
	}
	return context.WithValue(ctx, submissionKeyContext{}, key)
}

func SubmissionKeyFromContext(ctx context.Context) string {
	key, _ := ctx.Value(submissionKeyContext{}).(string)
	return strings.TrimSpace(key)
}

func PostJSON(ctx context.Context, config Config, path string, body interface{}, target interface{}) error {
	req, err := newJSONRequest(ctx, http.MethodPost, APIURL(config.BaseURL, path), config, body)
	if err != nil {
		return err
	}
	return DoJSON(req, target)
}

func PostJSONWithSubmissionKey(ctx context.Context, config Config, path string, body interface{}, target interface{}) error {
	return postJSONWithSubmissionKey(ctx, config, path, body, target, nil)
}

func postJSONWithSubmissionKey(ctx context.Context, config Config, path string, body interface{}, target interface{}, classify func(error) error) error {
	req, err := newJSONRequest(ctx, http.MethodPost, APIURL(config.BaseURL, path), config, body)
	if err != nil {
		return err
	}
	if key := SubmissionKeyFromContext(ctx); key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	req.GetBody = nil
	err = DoJSON(req, target)
	if classify != nil {
		err = classify(err)
	}
	return UncertainVideoSubmission(ctx, err)
}

func GetJSON(ctx context.Context, config Config, path string, target interface{}) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, APIURL(config.BaseURL, path), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+config.APIKey)
	outbound.ApplyOutboundHeaders(req, config.Headers)
	return DoJSON(req, target)
}

func PostForm(ctx context.Context, config Config, path string, contentType string, body io.Reader, target interface{}) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, APIURL(config.BaseURL, path), body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+config.APIKey)
	req.Header.Set("Content-Type", contentType)
	outbound.ApplyOutboundHeaders(req, config.Headers)
	applyManagedTeamHeader(req, config)
	return DoJSON(req, target)
}

func GetExternalBinary(ctx context.Context, rawURL string) ([]byte, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", err
	}
	return DoBinary(req)
}

func newProviderExternalRequest(ctx context.Context, config Config, rawURL string) (*http.Request, error) {
	ctx = context.WithValue(ctx, providerDownloadContext{}, true)
	downloadURL := ProviderDownloadURL(config.BaseURL, rawURL)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return nil, err
	}
	if SameProviderOrigin(config.BaseURL, downloadURL) {
		if auth, ok := ctx.Value(videoProtocolAuthContext{}).(protocol.ManifestAuth); ok {
			if err := ApplyProtocolAuth(req, config, auth); err != nil {
				return nil, err
			}
		} else {
			ApplyAuth(req, config)
		}
		outbound.ApplyOutboundHeaders(req, config.Headers)
	}
	return req, nil
}

func GetProviderExternalBinary(ctx context.Context, config Config, rawURL string) ([]byte, string, error) {
	req, err := newProviderExternalRequest(ctx, config, rawURL)
	if err != nil {
		return nil, "", err
	}
	return DoBinary(req)
}

// GetExternalVideoFile streams a remote video URL directly to a local file via
// outbound's resumable download cache when bound to ctx.
func GetExternalVideoFile(ctx context.Context, rawURL string) (string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", "", err
	}
	return executeVideoRequestToFile(req)
}

func getProviderExternalVideoFile(ctx context.Context, config Config, rawURL string) (string, string, error) {
	req, err := newProviderExternalRequest(ctx, config, rawURL)
	if err != nil {
		return "", "", err
	}
	return executeVideoRequestToFile(req)
}

func PostStreamingBinary(ctx context.Context, config Config, path string, body interface{}, onChunk func(string, []byte)) ([]byte, string, error) {
	req, err := newJSONRequest(ctx, http.MethodPost, APIURL(config.BaseURL, path), config, body)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Accept", "text/event-stream")
	return DoBinaryWithConsumer(req, onChunk)
}

func PostGeminiJSON(ctx context.Context, config Config, path string, body interface{}, target interface{}) error {
	req, err := newJSONRequest(ctx, http.MethodPost, GeminiURL(config.BaseURL, path), config, body)
	if err != nil {
		return err
	}
	req.Header.Set("x-goog-api-key", config.APIKey)
	outbound.ApplyOutboundHeaders(req, config.Headers)
	applyManagedTeamHeader(req, config)
	return DoJSON(req, target)
}

func GetGeminiJSON(ctx context.Context, config Config, path string, target interface{}) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, GeminiURL(config.BaseURL, path), nil)
	if err != nil {
		return err
	}
	req.Header.Set("x-goog-api-key", config.APIKey)
	outbound.ApplyOutboundHeaders(req, config.Headers)
	applyManagedTeamHeader(req, config)
	return DoJSON(req, target)
}

func newJSONRequest(ctx context.Context, method, rawURL string, config Config, body interface{}) (*http.Request, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("序列化上游请求失败：%w", err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, reader)
	if err != nil {
		return nil, err
	}
	ApplyAuth(req, config)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	outbound.ApplyOutboundHeaders(req, config.Headers)
	applyManagedTeamHeader(req, config)
	return req, nil
}

func applyManagedTeamHeader(req *http.Request, config Config) {
	if req == nil || req.Method == http.MethodGet || req.Method == http.MethodHead {
		return
	}
	if !managedConnection(config) {
		return
	}
	if teamID := strings.TrimSpace(config.ManagedTeamID); teamID != "" {
		req.Header.Set(beeftv.TeamIDHeader, teamID)
	}
}

func DoJSON(req *http.Request, target interface{}) error {
	data, mimeType, err := DoBinary(req)
	if err != nil {
		return err
	}
	if !strings.Contains(mimeType, "json") && !json.Valid(data) {
		return ResponseDecodeError{Err: fmt.Errorf("接口返回非 JSON 内容：%s", mimeType)}
	}
	if err := json.Unmarshal(data, target); err != nil {
		return ResponseDecodeError{Err: err}
	}
	if payload, ok := target.(*ImageResponse); ok {
		if payload.Error != nil && (payload.Error.Message != "" || normalizedUpstreamErrorCode(payload.Error.Code) != "") {
			encoded, _ := json.Marshal(payload.Error)
			raw := string(encoded)
			return NewPayloadError(raw, ClassifyText(raw).UserMessage())
		}
		if payload.Code != nil && businessCodeFailed(*payload.Code) {
			encoded, _ := json.Marshal(payload)
			raw := string(encoded)
			return NewPayloadError(raw, ClassifyText(raw).UserMessage())
		}
	}
	if payload, ok := target.(*map[string]interface{}); ok {
		if _, rawMessage, failed := PayloadBusinessFailure(*payload); failed {
			encoded, _ := json.Marshal(*payload)
			raw := string(encoded)
			if strings.TrimSpace(raw) == "" || raw == "null" {
				raw = rawMessage
			}
			return NewPayloadError(raw, ClassifyText(raw).UserMessage())
		}
		if errValue, ok := (*payload)["error"].(map[string]interface{}); ok && stringMapField(errValue, "message") != "" {
			encoded, _ := json.Marshal(*payload)
			raw := string(encoded)
			return NewPayloadError(raw, ClassifyText(raw).UserMessage())
		}
	}
	return nil
}

func DoBinary(req *http.Request) ([]byte, string, error) {
	var protocolErr error
	req, protocolErr = NegotiateImageReplay(req)
	if protocolErr != nil {
		return nil, "", protocolErr
	}
	if RecoverableImageEndpoint(req) {
		runtime, ok := RuntimeFromContext(req.Context())
		if !ok || runtime.Images == nil {
			return nil, "", ErrImageOwnerMissing
		}
		handled, data, mimeType, err := runtime.Images.Intercept(req)
		if !handled {
			return nil, "", ErrImageOwnerMissing
		}
		return data, mimeType, err
	}
	if runtime, ok := RuntimeFromContext(req.Context()); ok && runtime.Images != nil {
		handled, data, mimeType, err := runtime.Images.Intercept(req)
		if handled {
			return data, mimeType, err
		}
	}
	return DoBinaryWithConsumer(req, nil)
}

func DoBinaryWithConsumer(req *http.Request, onChunk func(string, []byte)) ([]byte, string, error) {
	return doBinaryWithAdmission(req, onChunk, nil)
}

// DoBinaryWithDispatchAdmission fences a paid send after local preflight and
// channel admission, immediately before transport can make its outcome unknown.
func DoBinaryWithDispatchAdmission(req *http.Request, admit func() error) ([]byte, string, error) {
	// 冻结图片提交的幂等合同只属于原端点；重定向不能把 POST 带到未核实的渠道。
	req = req.WithContext(context.WithValue(req.Context(), binaryNoRedirectContext{}, true))
	return doBinaryWithAdmission(req, nil, admit)
}

func doBinaryWithAdmission(req *http.Request, onChunk func(string, []byte), admit func() error) (responseData []byte, responseMime string, resultErr error) {
	startedAt := time.Now()
	trace := &transportTrace{}
	req = trace.attach(req)
	observation := TransportObservation{Request: req, StartedAt: startedAt, ResponseLimitBytes: MaxResponseBytes}
	defer func() {
		observation.Dispatched, observation.TransportPhase = trace.result(resultErr)
		if len(observation.Body) == 0 {
			observation.Body = responseData
		}
		observation.Err = resultErr
		if runtime, ok := RuntimeFromContext(req.Context()); ok && runtime.Receipts != nil {
			runtime.Receipts.Observe(observation)
		}
	}()
	requestTimeout := generationRequestTimeout(req)
	responseLimit := MaxResponseBytes
	channelID := ""
	runtime, hasRuntime := RuntimeFromContext(req.Context())
	usesGenerationCircuit := hasRuntime && runtime.Limits != nil && runtime.Call.RequestKind != "download"
	if hasRuntime && runtime.Limits != nil {
		channelID = runtime.Call.ChannelID
		limit, err := runtime.Limits.GeneratedFileBytes(req.Context())
		if err != nil {
			return nil, "", fmt.Errorf("读取生成资源限制失败：%w", err)
		}
		responseLimit = limit
		observation.ResponseLimitBytes = responseLimit
		// A completed asset's delivery route must not open or be blocked by
		// the model generation circuit. File and concurrency limits still apply.
		if usesGenerationCircuit {
			open, err := runtime.Limits.CircuitOpen(req.Context(), channelID)
			if err != nil {
				return nil, "", fmt.Errorf("读取渠道熔断状态失败：%w", err)
			}
			if open {
				return nil, "", CircuitOpenError{}
			}
		}
		slotID := channelID
		if slotID == "" {
			slotID = "custom:" + strings.ToLower(req.URL.Host)
		}
		release, concurrencyLimit, err := runtime.Limits.AcquireChannelSlot(req.Context(), channelID, slotID, requestTimeout+time.Minute)
		runtime.Call.ConcurrencyLimit = concurrencyLimit
		req = req.WithContext(WithRuntime(req.Context(), runtime))
		observation.Request = req
		if err != nil {
			return nil, "", err
		}
		defer release()
	}
	if _, err := outbound.ValidateOutboundURLContext(req.Context(), req.URL.String()); err != nil {
		return nil, "", err
	}
	outbound.ApplyDefaultOutboundHeaders(req)
	client := outbound.OutboundHTTPClient(requestTimeout)
	if download, _ := req.Context().Value(providerDownloadContext{}).(bool); download {
		checkRedirect := client.CheckRedirect
		leftOrigin := false
		client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
			if err := checkRedirect(next, via); err != nil {
				return err
			}
			if !SameProviderOrigin(req.URL.String(), next.URL.String()) {
				leftOrigin = true
			}
			// Go may copy custom headers (and same-host Authorization) to a CDN.
			// Never restore provider headers after leaving, even on a return hop.
			if leftOrigin {
				next.Header = make(http.Header)
				outbound.ApplyDefaultOutboundHeaders(next)
			}
			return nil
		}
	}
	if noRedirect, _ := req.Context().Value(binaryNoRedirectContext{}).(bool); noRedirect {
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	}
	if err := req.Context().Err(); err != nil {
		return nil, "", err
	}
	if admit != nil {
		if err := admit(); err != nil {
			return nil, "", err
		}
	}
	parentCtx := req.Context()
	readCtx, cancelRead := context.WithCancelCause(parentCtx)
	defer cancelRead(nil)
	req = req.WithContext(readCtx)
	observation.TransportRoute = outbound.RequestNetworkRoute(req, client.Transport)
	resp, err := client.Do(req)
	observation.Dispatched, observation.TransportPhase = trace.result(err)
	if err != nil {
		if usesGenerationCircuit {
			_ = runtime.Limits.RecordChannelResult(parentCtx, channelID, !errors.Is(err, context.Canceled))
		}
		if !observation.Dispatched && resp == nil && (req.Method == http.MethodPost || req.Method == http.MethodPut || req.Method == http.MethodPatch) {
			return nil, "", RequestNotSentError{Cause: err}
		}
		return nil, "", err
	}
	defer resp.Body.Close()
	var idleTimer *time.Timer
	var idleTimeout time.Duration
	if onChunk != nil {
		idleTimeout = streamReadIdleTimeout(parentCtx)
		if idleTimeout > 0 {
			idleTimer = time.AfterFunc(idleTimeout, func() {
				cancelRead(errUpstreamReadIdle)
			})
			defer idleTimer.Stop()
		}
	}
	observation.Headers = resp.Header.Clone()
	observation.HTTPStatus = resp.StatusCode
	observation.StatusCode = resp.StatusCode
	observation.DeclaredResponseBytes = resp.ContentLength
	observation.RequestID = firstNonEmpty(resp.Header.Get("X-Request-Id"), resp.Header.Get("Request-Id"), resp.Header.Get("X-Oneapi-Request-Id"))
	if resp.ContentLength > responseLimit {
		observation.Outcome = "response_limit"
		return nil, "", fmt.Errorf("上游响应超过 %s 限制", formatStorageLimit(responseLimit))
	}
	mimeType := resp.Header.Get("Content-Type")
	var buffered bytes.Buffer
	body := io.Reader(resp.Body)
	if observe := downloadObserverFrom(req.Context()); observe != nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		// Start transfer timing after headers arrive; an error response is not media.
		observe(0, resp.ContentLength)
		body = newProgressReader(resp.Body, resp.ContentLength, responseLimit, observe)
	}
	reader := io.LimitReader(body, responseLimit+1)
	chunk := make([]byte, 32<<10)
	for {
		readCount, readErr := reader.Read(chunk)
		observation.ReceivedBytes += int64(readCount)
		if readCount > 0 {
			if idleTimer != nil {
				idleTimer.Reset(idleTimeout)
			}
			if int64(buffered.Len()+readCount) > responseLimit {
				observation.Outcome = "response_limit"
				return nil, "", fmt.Errorf("上游响应超过 %s 限制", formatStorageLimit(responseLimit))
			}
			_, _ = buffered.Write(chunk[:readCount])
			if onChunk != nil {
				onChunk(mimeType, chunk[:readCount])
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			if errors.Is(context.Cause(readCtx), errUpstreamReadIdle) {
				if usesGenerationCircuit {
					_ = runtime.Limits.RecordChannelResult(parentCtx, channelID, true)
				}
				return nil, "", UpstreamStreamIdleTimeoutError{IdleTimeout: idleTimeout}
			}
			return nil, "", readErr
		}
	}
	data := buffered.Bytes()
	observation.Body = data
	if int64(len(data)) > responseLimit {
		return nil, "", fmt.Errorf("上游响应超过 %s 限制", formatStorageLimit(responseLimit))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if usesGenerationCircuit {
			_ = runtime.Limits.RecordChannelResult(parentCtx, channelID, resp.StatusCode >= 500)
		}
		httpErr := HTTPError{
			RequestID:           observation.RequestID,
			StatusCode:          resp.StatusCode,
			Status:              resp.Status,
			Body:                string(data),
			RetryAfter:          ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now()),
			IdempotencyReplayed: strings.EqualFold(resp.Header.Get("Idempotency-Replayed"), "true"),
			LimitScope:          strings.TrimSpace(resp.Header.Get("X-BeefAPI-Limit-Scope")),
		}
		observation.StatusCode = resp.StatusCode
		if gatewayReferenceNotSubmitted(req, resp, data) {
			return nil, "", RequestPreparationError{Cause: httpErr}
		}
		return nil, "", httpErr
	}
	observation.StatusCode = resp.StatusCode
	if usesGenerationCircuit {
		_ = runtime.Limits.RecordChannelResult(parentCtx, channelID, false)
	}
	return data, mimeType, nil
}

func generationRequestTimeout(req *http.Request) time.Duration {
	timeout := HTTPTimeout
	if deadline, ok := req.Context().Deadline(); ok {
		if remaining := time.Until(deadline); remaining > 0 {
			timeout = remaining
		}
	}
	// A generation may run for an hour; an individual GET must not inherit
	// that entire window and prevent the poll/download recovery loop from running.
	if req.Method == http.MethodGet {
		timeout = min(timeout, HTTPTimeout)
		if meta, ok := CallMetaFromContext(req.Context()); ok && meta.RequestKind != "download" && !strings.HasSuffix(req.URL.Path, "/content") {
			timeout = min(timeout, 45*time.Second)
		}
	}
	return timeout
}

func ParseRetryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil && at.After(now) {
		return at.Sub(now)
	}
	return 0
}

func PollingDeadline(ctx context.Context) time.Time {
	if deadline, ok := ctx.Deadline(); ok {
		return deadline
	}
	return time.Now().Add(VideoPollTimeout)
}

func GeneratedFileLimit(ctx context.Context) (int64, error) {
	runtime, ok := RuntimeFromContext(ctx)
	if !ok || runtime.Limits == nil {
		return MaxResponseBytes, nil
	}
	return runtime.Limits.GeneratedFileBytes(ctx)
}

func formatStorageLimit(value int64) string {
	if value%(1<<30) == 0 {
		return fmt.Sprintf("%dGB", value>>30)
	}
	return fmt.Sprintf("%dMB", value>>20)
}

func defaultString(value string, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func megabytes(value int64) int64 { return kernel.Megabytes(value) }
