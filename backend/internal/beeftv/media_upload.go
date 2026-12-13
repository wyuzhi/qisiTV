package beeftv

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"infinite-canvas/backend/internal/mediatools"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"time"
)

var ErrUploadIncomplete = errors.New("参考素材未能确认，请重新提交")
var ErrUploadRedirect = errors.New("参考素材上传不允许重定向")
var uploadControlTimeout = 30 * time.Second
var uploadCompleteTimeout = 125 * time.Second
var uploadPauseMin = 250 * time.Millisecond
var uploadPauseMaxRetryAfter = 65 * time.Second

type UploadPart struct {
	Number          int               `json:"number"`
	Bytes           int64             `json:"bytes"`
	Received        bool              `json:"received"`
	UploadURL       string            `json:"upload_url"`
	RequiredHeaders map[string]string `json:"required_headers"`
}

type UploadObservation struct {
	Request       *http.Request
	Response      *http.Response
	Err           error
	StartedAt     time.Time
	Dispatched    bool
	Phase, Route  string
	ReceivedBytes int64
}

type uploadContextKey struct{}
type UploadMeta struct {
	Kind    string
	Index   int
	Stage   string
	Attempt int
}

func UploadMetaFromContext(ctx context.Context) UploadMeta {
	value, _ := ctx.Value(uploadContextKey{}).(UploadMeta)
	return value
}
func WithUploadTarget(ctx context.Context, kind string, index int) context.Context {
	meta := UploadMetaFromContext(ctx)
	meta.Kind = kind
	meta.Index = index
	return context.WithValue(ctx, uploadContextKey{}, meta)
}
func withUploadMeta(ctx context.Context, stage string, attempt int) context.Context {
	meta := UploadMetaFromContext(ctx)
	meta.Stage = stage
	meta.Attempt = attempt
	return context.WithValue(ctx, uploadContextKey{}, meta)
}

type UploadError struct {
	Meta       UploadMeta
	Dispatched bool
	Phase      string
	Cause      error
}

func (e *UploadError) Error() string { return e.Cause.Error() }
func (e *UploadError) Unwrap() error { return e.Cause }
func uploadError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var known *UploadError
	if errors.As(err, &known) {
		return err
	}
	return &UploadError{Meta: UploadMetaFromContext(ctx), Cause: err}
}

type UploadPlan struct {
	PartBytes int64        `json:"part_bytes"`
	Parts     []UploadPart `json:"parts"`
}
type UploadSession struct {
	UploadURL       string            `json:"upload_url"`
	UploadMethod    string            `json:"upload_method"`
	RequiredHeaders map[string]string `json:"required_headers"`
	Ticket          string            `json:"ticket"`
	Multipart       *UploadPlan       `json:"multipart,omitempty"`
}
type UploadRequest struct {
	Resumable bool   `json:"resumable,omitempty"`
	Kind      string `json:"kind"`
	Purpose   string `json:"purpose,omitempty"`
	Bytes     int64  `json:"bytes"`
	SHA256    string `json:"sha256"`
	Mime      string `json:"mime"`
}
type UploadedMedia struct {
	URL       string    `json:"url"`
	Kind      string    `json:"kind"`
	Mime      string    `json:"mime"`
	Bytes     int64     `json:"bytes"`
	SHA256    string    `json:"sha256"`
	ExpiresAt time.Time `json:"expires_at,omitempty"`
}

func (c *MediaClient) uploadJSON(ctx context.Context, path string, body, out any) error {
	stage := "create"
	for _, value := range []string{"complete", "resume", "abort"} {
		if strings.HasSuffix(path, "/"+value) {
			stage = value
		}
	}
	meta := UploadMetaFromContext(ctx)
	if meta.Attempt == 0 {
		meta.Attempt = 1
	}
	ctx = withUploadMeta(ctx, stage, meta.Attempt)
	attemptTimeout := uploadControlTimeout
	if stage == "complete" {
		attemptTimeout = uploadCompleteTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, attemptTimeout)
	defer cancel()
	req, err := c.request(reqCtx, http.MethodPost, path, body)
	if err != nil {
		return uploadError(ctx, err)
	}
	data, _, err := c.send(req, 1<<20)
	if err != nil {
		return uploadError(ctx, err)
	}
	return uploadError(ctx, json.Unmarshal(data, out))
}
func (c *MediaClient) CreateUpload(ctx context.Context, request UploadRequest) (UploadSession, error) {
	var session UploadSession
	var err error
	request.Resumable = true
	for attempt := 0; attempt < 4; attempt++ {
		session = UploadSession{}
		err = c.uploadJSON(withUploadMeta(ctx, "create", attempt+1), "/media/uploads", request, &session)
		if err == nil {
			err = c.validateUpload(ctx, session, request.Bytes)
		}
		if err == nil || ctx.Err() != nil || !retryUploadControl(err) || attempt == 3 {
			break
		}
		if pauseErr := uploadPause(ctx, attempt, err); pauseErr != nil {
			return UploadSession{}, uploadError(withUploadMeta(ctx, "create", attempt+1), pauseErr)
		}
	}
	return session, uploadError(withUploadMeta(ctx, "create", 1), err)
}
func (c *MediaClient) validateUpload(ctx context.Context, s UploadSession, size int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.Ticket == "" {
		return errors.New("素材上传编号无效")
	}
	if s.Multipart == nil {
		if s.UploadMethod != "" && !strings.EqualFold(s.UploadMethod, http.MethodPut) {
			return errors.New("素材上传方式无效")
		}
		return c.validURLContext(ctx, s.UploadURL)
	}
	if s.Multipart.PartBytes <= 0 || len(s.Multipart.Parts) == 0 {
		return errors.New("素材上传分片无效")
	}
	var total int64
	for index, part := range s.Multipart.Parts {
		if part.Number != index+1 || part.Bytes <= 0 || part.Bytes > s.Multipart.PartBytes || (index < len(s.Multipart.Parts)-1 && part.Bytes != s.Multipart.PartBytes) {
			return errors.New("素材上传分片无效")
		}
		if !part.Received {
			if err := c.validURLContext(ctx, part.UploadURL); err != nil {
				return err
			}
		}
		if part.Bytes > size-total {
			return errors.New("素材上传分片大小不一致")
		}
		total += part.Bytes
	}
	if total != size {
		return errors.New("素材上传分片大小不一致")
	}
	return nil
}

func (c *MediaClient) ValidateUploadURL(ctx context.Context, raw string) error {
	return c.validURLContext(ctx, raw)
}
func (c *MediaClient) PutUploadBytes(ctx context.Context, session UploadSession, data []byte) error {
	return c.putStorage(ctx, session.UploadURL, session.RequiredHeaders, bytes.NewReader(data), int64(len(data)), 0, int64(len(data)), "参考素材")
}
func skipStorageHeader(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "authorization", "proxy-authorization", "cookie", "set-cookie", "host", "content-length", "connection", "transfer-encoding", "te", "trailer", "upgrade", "x-api-key", "x-goog-api-key":
		return true
	}
	return strings.HasPrefix(strings.ToLower(key), "x-canvas-")
}

func (c *MediaClient) confirmUpload(ctx context.Context, ticket string) (UploadedMedia, error) {
	var uploaded UploadedMedia
	var err error
	for attempt := 0; attempt < 4; attempt++ {
		err = c.uploadJSON(withUploadMeta(ctx, "complete", attempt+1), "/media/uploads/complete", map[string]string{"ticket": ticket}, &uploaded)
		if err == nil || ctx.Err() != nil || !retryUploadControl(err) || attempt == 3 {
			break
		}
		if err = uploadPause(ctx, attempt, err); err != nil {
			return uploaded, uploadError(withUploadMeta(ctx, "complete", attempt+1), err)
		}
	}
	if err == nil {
		if uploaded.URL == "" {
			err = ErrUploadIncomplete
		} else {
			err = c.validURLContext(ctx, uploaded.URL)
		}
	}
	return uploaded, uploadError(withUploadMeta(ctx, "complete", 1), err)
}

func retryUploadControl(err error) bool {
	var certificate *tls.CertificateVerificationError
	var authority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	if errors.Is(err, context.Canceled) || errors.As(err, &certificate) || errors.As(err, &authority) || errors.As(err, &hostname) || errors.As(err, &invalid) {
		return false
	}
	var upstream *MediaHTTPError
	if errors.As(err, &upstream) {
		if upstream.StatusCode == http.StatusTooManyRequests {
			if strings.EqualFold(strings.TrimSpace(upstream.TaskError.Code), "upload_without_usage_limit") {
				return false
			}
			if upstream.RetryAfter > uploadPauseMaxRetryAfter {
				return false
			}
			return true
		}
		if upstream.StatusCode == http.StatusRequestTimeout {
			return true
		}
		return upstream.StatusCode >= 500 && upstream.StatusCode != http.StatusNotImplemented
	}
	var network net.Error
	var dns *net.DNSError
	if errors.As(err, &dns) {
		return dns.Timeout() || dns.Temporary()
	}
	return errors.As(err, &network) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

func RetryUploadError(err error) bool { return retryUploadControl(err) }

func uploadPauseDuration(attempt int, err error) time.Duration {
	delay := uploadPauseMin * time.Duration(1<<min(attempt, 2))
	var upstream *MediaHTTPError
	if errors.As(err, &upstream) && upstream.StatusCode == http.StatusTooManyRequests && upstream.RetryAfter > 0 {
		delay = upstream.RetryAfter
		if delay < uploadPauseMin {
			delay = uploadPauseMin
		}
		if delay > uploadPauseMaxRetryAfter {
			delay = uploadPauseMaxRetryAfter
		}
	}
	return delay
}

func uploadPause(ctx context.Context, attempt int, err error) error {
	timer := time.NewTimer(uploadPauseDuration(attempt, err))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// The same ticket survives PUT errors. Complete first checks a lost storage
// acknowledgement; multipart resume refreshes signatures and received parts.
// No upload failure can dispatch a generation or fall back through the API.
func (c *MediaClient) CompleteUpload(ctx context.Context, session UploadSession, data []byte, label string) (result UploadedMedia, resultErr error) {
	return c.CompleteUploadSource(ctx, session, bytes.NewReader(data), int64(len(data)), label)
}

// CompleteUploadSource uploads source to object storage and confirms the ticket.
// When session.Multipart is non-nil, source must be safe for concurrent ReadAt
// calls from up to multipartUploadConcurrency workers.
func (c *MediaClient) CompleteUploadSource(ctx context.Context, session UploadSession, source io.ReaderAt, size int64, label string) (result UploadedMedia, resultErr error) {
	defer func() {
		if resultErr != nil && session.Multipart != nil && session.Ticket != "" {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			var ignored map[string]any
			_ = c.uploadJSON(cleanup, "/media/uploads/abort", map[string]string{"ticket": session.Ticket}, &ignored)
		}
	}()
	if err := c.validateUpload(ctx, session, size); err != nil {
		return result, err
	}
	maxAttempts := 4
	if session.Multipart == nil {
		maxAttempts = 3
	}
	for attempt := 0; attempt < maxAttempts; attempt++ {
		ctx := withUploadMeta(ctx, "put", attempt+1)
		var putErr error
		if session.Multipart == nil {
			if c.Progress != nil {
				c.Progress(label, 0, size, "resuming")
			}
			putErr = c.putStorage(ctx, session.UploadURL, session.RequiredHeaders, io.NewSectionReader(source, 0, size), size, 0, size, label)
		} else {
			putErr = c.uploadMultipartParts(ctx, session.Multipart.Parts, source, size, label)
		}
		if putErr != nil && !(session.Multipart == nil && retryUploadControl(putErr)) && !(session.Multipart != nil && isResumableMultipartPutError(putErr)) {
			return result, putErr
		}
		if putErr == nil {
			if c.Progress != nil {
				c.Progress(label, size, size, "processing")
			}
			return c.confirmUpload(ctx, session.Ticket)
		}
		// A single PUT may have reached storage despite a lost acknowledgement.
		// Multipart resumes its existing part receipts before sending more bytes.
		if session.Multipart == nil {
			completed, confirmErr := c.confirmUpload(ctx, session.Ticket)
			if confirmErr == nil {
				return completed, nil
			}
			var incomplete *MediaHTTPError
			if !errors.As(confirmErr, &incomplete) || incomplete.StatusCode != 400 || (incomplete.TaskError.Code != "video_reference_upload_incomplete" && incomplete.TaskError.Code != "media_upload_incomplete") {
				return result, confirmErr
			}
		}
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		resultErr = putErr
		if attempt == maxAttempts-1 {
			break
		}
		if err := uploadPause(ctx, attempt, putErr); err != nil {
			return result, err
		}
		if session.Multipart != nil {
			var resumed UploadSession
			if err := c.uploadJSON(ctx, "/media/uploads/resume", map[string]string{"ticket": session.Ticket}, &resumed); err != nil {
				return result, err
			}
			if resumed.Ticket != session.Ticket || resumed.Multipart == nil || resumed.Multipart.PartBytes != session.Multipart.PartBytes {
				return result, errors.New("恢复上传的素材编号或分片发生变化")
			}
			if err := c.validateUpload(ctx, resumed, size); err != nil {
				return result, err
			}
			session = resumed
		}
	}
	return result, resultErr
}

type mediaReadSeekerAt interface {
	io.Reader
	io.Seeker
	io.ReaderAt
}
type mediaContextReader struct {
	ctx context.Context
	io.Reader
}

func (r mediaContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func (c *MediaClient) UploadReference(ctx context.Context, ref LocalMediaReference) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if ref.StorageKey != "" {
		ref.URL = ""
	}
	if ref.URL != "" && !strings.HasPrefix(ref.URL, "data:") {
		// Forwarded references are validated and fetched by BeefTV. Do not
		// require this desktop's DNS/network route to fetch the same URL.
		parsed, err := url.Parse(ref.URL)
		if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" || (parsed.Scheme != "https" && parsed.Scheme != "http") {
			return "", errors.New("参考素材需要可访问的 HTTPS 链接")
		}
		if ref.Kind == "image" && ref.Role != "source" {
			return ref.URL, nil
		}
		// Measured video/audio and upscale sources must be finalized by the
		// upload-ticket validator. Transfer ownership of the opened temp file to
		// the recursive UploadReference call so shared singleflight leaders never
		// lose their file descriptor on early caller cancellation.
		body, mime, size, err := c.openRemoteReference(ctx, ref.URL, ref.MaxBytes)
		if err != nil {
			return "", err
		}
		handedOff := false
		defer func() {
			if !handedOff {
				_ = body.Close()
			}
		}()
		copy := *c
		copy.Open = func(context.Context, string) (io.ReadCloser, string, int64, error) {
			handedOff = true
			return body, mime, size, nil
		}
		ref.URL, ref.StorageKey, ref.MIME = "", "remote-reference", mime
		return copy.UploadReference(ctx, ref)
	}
	var cleanups []func()
	runCleanups := func() {
		for i := len(cleanups) - 1; i >= 0; i-- {
			cleanups[i]()
		}
		cleanups = nil
	}
	defer func() { runCleanups() }()
	mime := ref.MIME
	inline := ref.DataURL
	if inline == "" {
		inline = ref.URL
	}
	var source mediaReadSeekerAt
	if strings.HasPrefix(inline, "data:") {
		parts := strings.SplitN(inline, ",", 2)
		if len(parts) != 2 || !strings.HasSuffix(parts[0], ";base64") {
			return "", errors.New("参考素材编码无效")
		}
		data, err := base64.StdEncoding.DecodeString(parts[1])
		if err != nil {
			return "", err
		}
		source = bytes.NewReader(data)
		mime = strings.TrimSuffix(strings.TrimPrefix(parts[0], "data:"), ";base64")
	} else {
		if c.Open == nil || ref.StorageKey == "" {
			return "", errors.New("参考素材无法读取")
		}
		body, contentType, knownBytes, err := c.Open(ctx, ref.StorageKey)
		if err != nil {
			return "", err
		}
		cleanups = append(cleanups, func() { _ = body.Close() })
		if ref.MaxBytes > 0 && knownBytes > ref.MaxBytes {
			return "", errors.New("参考素材超过当前模型文件大小限制")
		}
		if mime == "" {
			mime = contentType
		}
		if seekable, ok := body.(mediaReadSeekerAt); ok {
			source = seekable
		} else {
			// Some owned resources are remote streams. Spool only these sources; local
			// files are hashed and uploaded directly with bounded buffers.
			file, err := os.CreateTemp("", "beeftv-media-*")
			if err != nil {
				return "", err
			}
			tmpPath := file.Name()
			cleanups = append(cleanups, func() {
				_ = file.Close()
				_ = os.Remove(tmpPath)
			})
			reader := io.Reader(mediaContextReader{ctx, body})
			if ref.MaxBytes > 0 {
				reader = io.LimitReader(reader, ref.MaxBytes+1)
			}
			size, err := io.Copy(file, reader)
			if err != nil {
				return "", err
			}
			if ref.MaxBytes > 0 && size > ref.MaxBytes {
				return "", errors.New("参考素材超过当前模型文件大小限制")
			}
			source = file
		}
	}
	if _, err := source.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	digest := sha256.New()
	reader := io.Reader(mediaContextReader{ctx, source})
	if ref.MaxBytes > 0 {
		reader = io.LimitReader(reader, ref.MaxBytes+1)
	}
	size, err := io.Copy(digest, reader)
	if err != nil {
		return "", err
	}
	if size == 0 {
		return "", errors.New("参考素材为空")
	}
	if ref.MaxBytes > 0 && size > ref.MaxBytes {
		return "", errors.New("参考素材超过当前模型文件大小限制")
	}
	header := make([]byte, min(size, 512))
	if _, err := source.ReadAt(header, 0); err != nil && err != io.EOF {
		return "", err
	}
	detected := normalizeReferenceMime(ref.Kind, detectMediaContentType(header))
	if strings.HasPrefix(detected, ref.Kind+"/") {
		mime = detected
	}
	mime = normalizeReferenceMime(ref.Kind, mime)
	if ref.Kind == "image" && isTranscodableImageMime(mime) {
		pngData, transcodeErr := transcodeImageReferenceToPNG(ctx, source, size)
		if transcodeErr != nil || len(pngData) == 0 {
			label := referenceUploadLabel("image", ref.Role)
			return "", fmt.Errorf("%s为 AVIF/HEIC 等暂不支持的格式，请转换为 PNG、JPEG 或 WebP 后重试", label)
		}
		source = bytes.NewReader(pngData)
		size = int64(len(pngData))
		if ref.MaxBytes > 0 && size > ref.MaxBytes {
			return "", errors.New("参考素材超过当前模型文件大小限制")
		}
		digest.Reset()
		_, _ = digest.Write(pngData)
		mime = "image/png"
	}
	if ref.Kind == "audio" && isTranscodableAudioMime(mime) {
		if converted, convertedMime, transcodeErr := transcodeAudioReference(ctx, source, size); transcodeErr == nil && len(converted) > 0 {
			source = bytes.NewReader(converted)
			size = int64(len(converted))
			if ref.MaxBytes > 0 && size > ref.MaxBytes {
				return "", errors.New("参考素材超过当前模型文件大小限制")
			}
			digest.Reset()
			_, _ = digest.Write(converted)
			mime = convertedMime
		}
	}
	if !mimeMatchesReferenceKind(ref.Kind, mime) {
		return "", errors.New("参考素材格式与类型不一致")
	}
	if c.InspectReference != nil {
		if err := c.InspectReference(ctx, ref, source, size, mime); err != nil {
			return "", err
		}
	}
	hash := hex.EncodeToString(digest.Sum(nil))
	doUpload := func(uploadCtx context.Context) (UploadedMedia, error) {
		session, err := c.CreateUpload(uploadCtx, UploadRequest{Kind: ref.Kind, Purpose: ref.Purpose, Bytes: size, Mime: mime, SHA256: hash})
		if err != nil {
			return UploadedMedia{}, err
		}
		uploaded, err := c.CompleteUploadSource(uploadCtx, session, source, size, referenceUploadLabel(ref.Kind, ref.Role))
		if err != nil {
			return UploadedMedia{}, err
		}
		if uploaded.Kind != ref.Kind || uploaded.Bytes != size || uploaded.SHA256 != hash || !mimeMatchesReferenceKind(ref.Kind, uploaded.Mime) {
			return UploadedMedia{}, uploadError(withUploadMeta(uploadCtx, "complete", 1), ErrUploadIncomplete)
		}
		return uploaded, nil
	}
	var (
		uploaded  UploadedMedia
		uploadErr error
	)
	if c.UploadCache != nil {
		cacheKey := buildUploadCacheKey(c.BaseURL, c.APIKey, ref.Kind, ref.Purpose, hash, size)
		takeOwnership := func() func() {
			owned := cleanups
			cleanups = nil
			return func() {
				for i := len(owned) - 1; i >= 0; i-- {
					owned[i]()
				}
			}
		}
		uploaded, uploadErr = c.UploadCache.Do(ctx, cacheKey, doUpload, takeOwnership)
	} else {
		uploaded, uploadErr = doUpload(ctx)
	}
	if uploadErr != nil {
		var shared *UploadError
		if errors.As(uploadErr, &shared) {
			callerMeta := UploadMetaFromContext(ctx)
			if callerMeta.Kind != "" || callerMeta.Index != 0 {
				cloned := *shared
				if callerMeta.Kind != "" {
					cloned.Meta.Kind = callerMeta.Kind
				}
				if callerMeta.Index != 0 {
					cloned.Meta.Index = callerMeta.Index
				}
				return "", &cloned
			}
		}
		return "", uploadErr
	}
	if c.ReferenceUploaded != nil {
		c.ReferenceUploaded(ref, uploaded)
	}
	return uploaded.URL, nil
}

func referenceUploadLabel(kind, role string) string {
	switch strings.TrimSpace(role) {
	case "first_frame":
		return "首帧参考图"
	case "last_frame":
		return "尾帧参考图"
	case "middle_frame":
		return "中间帧参考图"
	case "mask":
		return "局部蒙版"
	case "edit_source":
		return "编辑源图"
	case "source":
		switch kind {
		case "image":
			return "源图片"
		case "video":
			return "源视频"
		case "audio":
			return "源音频"
		default:
			return "源素材"
		}
	case "subtitle":
		return "目标字幕文件"
	case "", "reference", "reference_image", "reference_video", "reference_audio":
		switch kind {
		case "image":
			return "参考图片"
		case "video":
			return "参考视频"
		case "audio":
			return "参考音频"
		default:
			return "参考素材"
		}
	default:
		return strings.TrimSpace(role)
	}
}

type mediaReferenceFile struct{ *os.File }

func (f mediaReferenceFile) Close() error {
	err := f.File.Close()
	_ = os.Remove(f.Name())
	return err
}

func (c *MediaClient) openRemoteReference(ctx context.Context, raw string, maxBytes int64) (mediaReferenceFile, string, int64, error) {
	if maxBytes <= 0 {
		return mediaReferenceFile{}, "", 0, errors.New("参考素材缺少下载大小限制")
	}
	ctx = c.networkContext(ctx)
	if err := c.validURLContext(ctx, raw); err != nil {
		return mediaReferenceFile{}, "", 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return mediaReferenceFile{}, "", 0, err
	}
	response, err := c.storageClient("参考素材重定向次数过多").Do(req)
	if err != nil {
		return mediaReferenceFile{}, "", 0, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.ContentLength > maxBytes {
		return mediaReferenceFile{}, "", 0, errors.New("参考素材无法下载或超过文件大小限制")
	}
	file, err := os.CreateTemp("", "beeftv-reference-*")
	if err != nil {
		return mediaReferenceFile{}, "", 0, err
	}
	result := mediaReferenceFile{file}
	size, err := io.Copy(file, io.LimitReader(mediaContextReader{ctx, response.Body}, maxBytes+1))
	if err == nil && size > maxBytes {
		err = errors.New("参考素材超过文件大小限制")
	}
	if err == nil && size == 0 {
		err = errors.New("参考素材为空")
	}
	if err != nil {
		_ = result.Close()
		return mediaReferenceFile{}, "", 0, err
	}
	return result, response.Header.Get("Content-Type"), size, nil
}

func detectMediaContentType(header []byte) string {
	if len(header) >= 4 && ((header[0] == 'I' && header[1] == 'I' && header[2] == '*' && header[3] == 0) || (header[0] == 'M' && header[1] == 'M' && header[2] == 0 && header[3] == '*')) {
		return "image/tiff"
	}
	if len(header) >= 4 && string(header[:4]) == "OggS" {
		return "audio/ogg"
	}
	if len(header) >= 4 && string(header[:4]) == "fLaC" {
		return "audio/flac"
	}
	if len(header) >= 12 && string(header[4:8]) == "ftyp" {
		switch string(header[8:12]) {
		case "avif", "avis":
			return "image/avif"
		case "heic", "heix", "mif1", "msf1":
			return "image/heic"
		case "qt  ":
			return "video/quicktime"
		case "M4A ", "M4B ":
			return "audio/mp4"
		}
	}
	return strings.ToLower(strings.TrimSpace(strings.Split(http.DetectContentType(header), ";")[0]))
}

func normalizeReferenceMime(kind, raw string) string {
	mime := strings.ToLower(strings.TrimSpace(raw))
	if semi := strings.IndexByte(mime, ';'); semi >= 0 {
		mime = strings.TrimSpace(mime[:semi])
	}
	if kind == "image" {
		switch mime {
		case "image/jpg", "image/pjpeg":
			return "image/jpeg"
		case "image/x-png":
			return "image/png"
		case "image/x-bmp":
			return "image/bmp"
		}
	}
	if kind == "audio" {
		switch mime {
		case "audio/mp3", "audio/x-mpeg", "audio/x-mp3":
			return "audio/mpeg"
		case "audio/wave", "audio/x-wav", "audio/vnd.wave":
			return "audio/wav"
		case "application/ogg", "audio/opus", "audio/x-opus+ogg":
			return "audio/ogg"
		case "audio/x-m4a", "audio/m4a":
			return "audio/mp4"
		case "audio/x-flac":
			return "audio/flac"
		case "audio/x-aac":
			return "audio/aac"
		case "video/webm":
			return "audio/webm"
		case "video/mp4":
			return "audio/mp4"
		}
	}
	if kind == "subtitle" {
		switch mime {
		case "text/plain", "application/x-subrip", "text/srt", "text/x-srt", "":
			return "text/plain"
		}
	}
	return mime
}

func mimeMatchesReferenceKind(kind, mime string) bool {
	if kind == "subtitle" {
		return mime == "text/plain" || mime == "application/x-subrip" || mime == "text/srt" || mime == "text/x-srt"
	}
	return strings.HasPrefix(mime, kind+"/")
}

func isTranscodableImageMime(mime string) bool {
	switch mime {
	case "image/avif", "image/heic", "image/heif", "image/x-icon", "image/vnd.microsoft.icon":
		return true
	default:
		return false
	}
}

func isTranscodableAudioMime(mime string) bool {
	switch mime {
	case "audio/ogg", "audio/mp4", "audio/aac", "audio/flac", "audio/webm", "audio/x-ms-wma", "audio/amr", "audio/3gpp":
		return true
	default:
		return false
	}
}

func transcodeAudioReference(ctx context.Context, source io.ReaderAt, size int64) ([]byte, string, error) {
	ffmpeg, err := mediatools.ResolveFFmpeg()
	if err != nil {
		return nil, "", err
	}
	tmp, err := os.CreateTemp("", "beeftv-ref-aud-*")
	if err != nil {
		return nil, "", err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := io.Copy(tmp, io.NewSectionReader(source, 0, size)); err != nil {
		_ = tmp.Close()
		return nil, "", err
	}
	if err := tmp.Close(); err != nil {
		return nil, "", err
	}
	// Preserve original sample rate and channel layout in lossless PCM WAV so
	// stereo music/SFX references and stem separation sources keep full fidelity.
	wavTmp, wavErr := os.CreateTemp("", "beeftv-ref-aud-out-*.wav")
	if wavErr != nil {
		return nil, "", wavErr
	}
	wavPath := wavTmp.Name()
	_ = wavTmp.Close()
	defer os.Remove(wavPath)
	cmd := exec.CommandContext(ctx, ffmpeg, "-y", "-v", "error", "-i", tmpPath, "-vn", "-c:a", "pcm_s16le", wavPath)
	mediatools.HideConsole(cmd)
	if err := cmd.Run(); err != nil {
		return nil, "", err
	}
	data, err := os.ReadFile(wavPath)
	if err != nil {
		return nil, "", err
	}
	return data, "audio/wav", nil
}

func transcodeImageReferenceToPNG(ctx context.Context, source io.ReaderAt, size int64) ([]byte, error) {
	ffmpeg, err := mediatools.ResolveFFmpeg()
	if err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp("", "beeftv-ref-img-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := io.Copy(tmp, io.NewSectionReader(source, 0, size)); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, ffmpeg,
		"-v", "error",
		"-i", tmpPath,
		"-frames:v", "1",
		"-f", "image2pipe",
		"-vcodec", "png",
		"-",
	)
	mediatools.HideConsole(cmd)
	return cmd.Output()
}
