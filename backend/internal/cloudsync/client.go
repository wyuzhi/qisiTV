package cloudsync

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/outbound"
)

const (
	defaultAPITimeout       = 45 * time.Second
	defaultBlobTimeout      = 15 * time.Minute
	maxAPIResponseBodyBytes = 64 << 20
	maxCanvasListPages      = 200
	canvasListPageLimit     = 100
	syncAPIPathPrefix       = "/v1/beeftv/sync"
)

// Client speaks the remote /v1/beeftv/sync/* JSON API and performs direct
// streaming COS presigned PUT/GET blob transfers with strict SSRF, redirect,
// desktop proxy, and SHA-256 verification guards.
type Client struct {
	apiClient           *http.Client
	blobClient          *http.Client
	allowUnsafeTestURLs bool
}

func NewClient(apiClient, blobClient *http.Client) *Client {
	c := &Client{}
	if apiClient == nil {
		apiClient = outbound.OutboundHTTPClient(defaultAPITimeout)
		// Never follow redirects on Bearer-authenticated control-plane API calls.
		apiClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}
	c.apiClient = apiClient

	if blobClient == nil {
		strict := outbound.StrictPublicHTTPSClient(defaultBlobTimeout)
		strict.CheckRedirect = c.checkBlobRedirect
		blobClient = strict
	}
	c.blobClient = blobClient
	return c
}

func (c *Client) checkBlobRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 3 {
		return errors.New("云端素材传输重定向次数过多")
	}
	req.Header.Del("Authorization")
	req.Header.Del("Proxy-Authorization")
	req.Header.Del("Cookie")
	if c.allowUnsafeTestURLs {
		return nil
	}
	if len(via) > 0 && !strings.EqualFold(req.URL.Hostname(), via[0].URL.Hostname()) {
		return kernel.BadAuthRequest("云端素材传输拒绝跨主机重定向")
	}
	_, err := c.validateCOSPresignedURL(req.Context(), req.URL.String())
	return err
}

func isAllowedCOSHost(host string) bool {
	h := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	const suffix = ".myqcloud.com"
	return len(h) > len(suffix) && strings.HasSuffix(h, suffix)
}

func (c *Client) validateCOSPresignedURL(ctx context.Context, rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, kernel.NewAppError(http.StatusBadGateway, "云端未返回有效的素材存储地址")
	}
	if c.allowUnsafeTestURLs {
		parsed, err := url.Parse(trimmed)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
			return nil, kernel.BadAuthRequest("测试素材存储地址无效")
		}
		return parsed, nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" {
		return nil, kernel.BadAuthRequest("云端素材地址必须使用安全的 HTTPS 链接")
	}
	if !isAllowedCOSHost(parsed.Hostname()) {
		return nil, kernel.BadAuthRequest("云端素材地址主机不在允许的 COS 域名白名单内")
	}
	return outbound.ValidateStrictPublicHTTPSURLContext(ctx, trimmed)
}

func normalizeSyncBaseURL(origin string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(origin), "/")
	if trimmed == "" {
		return "", ErrNotConnected()
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", kernel.NewAppError(http.StatusBadRequest, "云同步服务地址无效")
	}
	path := strings.TrimRight(parsed.Path, "/")
	if strings.HasSuffix(strings.ToLower(path), "/v1") {
		path = path[:len(path)-3]
	}
	parsed.Path = path + syncAPIPathPrefix
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return strings.TrimRight(parsed.String(), "/"), nil
}

type remoteEnvelope struct {
	Success bool            `json:"success"`
	Code    FlexID          `json:"code"`
	Message string          `json:"message"`
	Msg     string          `json:"msg"`
	Data    json.RawMessage `json:"data"`
}

func (e remoteEnvelope) errorMessage(fallback string) string {
	if msg := strings.TrimSpace(e.Message); msg != "" {
		return msg
	}
	if msg := strings.TrimSpace(e.Msg); msg != "" {
		return msg
	}
	return fallback
}

func (c *Client) doJSON(ctx context.Context, cred Credential, method, relPath string, reqBody any, out any) error {
	base, err := normalizeSyncBaseURL(cred.Origin)
	if err != nil {
		return err
	}
	if strings.TrimSpace(cred.APIKey) == "" {
		return ErrNotConnected()
	}
	var bodyReader io.Reader
	if reqBody != nil {
		encoded, marshalErr := json.Marshal(reqBody)
		if marshalErr != nil {
			return fmt.Errorf("编码云同步请求失败: %w", marshalErr)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+relPath, bodyReader)
	if err != nil {
		return fmt.Errorf("构造云同步请求失败: %w", err)
	}
	outbound.ApplyDefaultOutboundHeaders(req)
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(cred.APIKey))
	req.Header.Set("Accept", "application/json")
	if teamID := strings.TrimSpace(cred.TeamID); teamID != "" {
		req.Header.Set("X-BeefTV-Team-Id", teamID)
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.apiClient.Do(req)
	if err != nil {
		return &kernel.AppError{
			Status:  http.StatusBadGateway,
			Code:    http.StatusBadGateway,
			Reason:  "sync_network_error",
			Message: "无法连接云同步服务，请检查网络后重试",
			Cause:   err,
		}
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAPIResponseBodyBytes+1))
	if err != nil {
		return &kernel.AppError{
			Status:  http.StatusBadGateway,
			Code:    http.StatusBadGateway,
			Reason:  "sync_network_error",
			Message: "读取云同步响应失败，请重试",
			Cause:   err,
		}
	}
	if int64(len(raw)) > maxAPIResponseBodyBytes {
		return kernel.NewAppError(http.StatusBadGateway, "云同步响应体积超出限制")
	}

	var env remoteEnvelope
	parseErr := json.Unmarshal(raw, &env)

	// Detect revision conflicts by HTTP 409 status regardless of exact error code string.
	if resp.StatusCode == http.StatusConflict {
		var info ConflictInfo
		msg := "云端画布存在更新版本"
		if parseErr == nil {
			if len(bytes.TrimSpace(env.Data)) > 0 {
				_ = json.Unmarshal(env.Data, &info)
			}
			msg = env.errorMessage(msg)
		}
		return &ConflictError{
			Message: msg,
			Info:    info,
		}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 || (parseErr == nil && !env.Success) {
		return mapRemoteError(resp.StatusCode, env, parseErr)
	}
	if parseErr != nil {
		return kernel.NewAppError(http.StatusBadGateway, "云同步服务返回了无效的响应格式")
	}
	if out != nil && len(bytes.TrimSpace(env.Data)) > 0 && !bytes.Equal(bytes.TrimSpace(env.Data), []byte("null")) {
		if err := json.Unmarshal(env.Data, out); err != nil {
			return fmt.Errorf("解析云同步数据失败: %w", err)
		}
	}
	return nil
}

func mapRemoteError(status int, env remoteEnvelope, parseErr error) error {
	code := ""
	msg := ""
	if parseErr == nil {
		code = strings.TrimSpace(env.Code.String())
		msg = env.errorMessage("")
	}
	switch {
	case status == http.StatusUnauthorized:
		if msg == "" {
			msg = "云同步鉴权失败，请重新连接 BeefTV 账号"
		}
		return &kernel.AppError{Status: http.StatusUnauthorized, Code: http.StatusUnauthorized, Reason: "sync_unauthorized", Message: msg}
	case status == http.StatusForbidden:
		if msg == "" {
			msg = "当前账号无权使用云同步服务"
		}
		return &kernel.AppError{Status: http.StatusForbidden, Code: http.StatusForbidden, Reason: "sync_forbidden", Message: msg}
	case status == http.StatusNotFound:
		if msg == "" {
			msg = "云端画布或版本不存在"
		}
		return &kernel.AppError{Status: http.StatusNotFound, Code: http.StatusNotFound, Reason: "not_found", Message: msg}
	case status == http.StatusPaymentRequired || code == ReasonMembershipExpired:
		if msg == "" {
			msg = "当前空间会员已到期，支持拉取备份，请续费后再上传新内容"
		}
		return &kernel.AppError{Status: http.StatusPaymentRequired, Code: http.StatusPaymentRequired, Reason: ReasonMembershipExpired, Message: msg}
	case status == http.StatusTooManyRequests && code == ReasonDownloadQuotaExceeded:
		if msg == "" {
			msg = "本月云端下载流量已达上限，可升级会员或等待下月 1 日自动重置"
		}
		return &kernel.AppError{Status: http.StatusTooManyRequests, Code: http.StatusTooManyRequests, Reason: ReasonDownloadQuotaExceeded, Message: msg}
	case code == ReasonMemberStorageQuotaExceeded:
		if msg == "" {
			msg = "你在当前团队的个人存储上限已满，请联系团队管理员调额"
		}
		return &kernel.AppError{Status: http.StatusRequestEntityTooLarge, Code: http.StatusRequestEntityTooLarge, Reason: ReasonMemberStorageQuotaExceeded, Message: msg}
	case status == http.StatusRequestEntityTooLarge || code == ReasonQuotaExceeded:
		if msg == "" {
			msg = "云端存储空间不足，请清理旧画布或升级会员容量"
		}
		return &kernel.AppError{Status: http.StatusRequestEntityTooLarge, Code: http.StatusRequestEntityTooLarge, Reason: ReasonQuotaExceeded, Message: msg}
	default:
		if status < 400 || status > 599 {
			status = http.StatusBadGateway
		}
		if msg == "" {
			msg = fmt.Sprintf("云同步请求失败（HTTP %d）", status)
		}
		reason := kernel.ErrorReason(code)
		if reason == "" {
			reason = kernel.ReasonForStatus(status)
		}
		return &kernel.AppError{Status: status, Code: status, Reason: reason, Message: msg}
	}
}

func (c *Client) GetStatus(ctx context.Context, cred Credential) (SyncStatus, error) {
	var status SyncStatus
	if err := c.doJSON(ctx, cred, http.MethodGet, "/status", nil, &status); err != nil {
		return SyncStatus{}, err
	}
	return status, nil
}

func (c *Client) PresignUpload(ctx context.Context, cred Credential, items []PresignUploadItem) (PresignUploadResponse, error) {
	var resp PresignUploadResponse
	if err := c.doJSON(ctx, cred, http.MethodPost, "/blobs/presign-upload", PresignUploadRequest{Items: items}, &resp); err != nil {
		return PresignUploadResponse{}, err
	}
	return resp, nil
}

func (c *Client) ConfirmBlobs(ctx context.Context, cred Credential, sha256s []string) (ConfirmBlobsResponse, error) {
	var resp ConfirmBlobsResponse
	if err := c.doJSON(ctx, cred, http.MethodPost, "/blobs/confirm", ConfirmBlobsRequest{SHA256s: sha256s}, &resp); err != nil {
		return ConfirmBlobsResponse{}, err
	}
	return resp, nil
}

func (c *Client) PresignDownload(ctx context.Context, cred Credential, sha256s []string) (PresignDownloadResponse, error) {
	var resp PresignDownloadResponse
	if err := c.doJSON(ctx, cred, http.MethodPost, "/blobs/presign-download", PresignDownloadRequest{SHA256s: sha256s}, &resp); err != nil {
		return PresignDownloadResponse{}, err
	}
	return resp, nil
}

// ListCanvases paginates through all pages of GET /v1/beeftv/sync/canvases
// including deleted tombstones so the client accurately classifies deleted items.
func (c *Client) ListCanvases(ctx context.Context, cred Credential) ([]CloudCanvasSummary, error) {
	var all []CloudCanvasSummary
	cursor := ""
	seenCursors := map[string]struct{}{}

	for page := 0; page < maxCanvasListPages; page++ {
		q := url.Values{}
		q.Set("include_deleted", "1")
		q.Set("limit", strconv.Itoa(canvasListPageLimit))
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var resp struct {
			Items      []CloudCanvasSummary `json:"items"`
			HasMore    bool                 `json:"has_more"`
			NextCursor string               `json:"next_cursor"`
			ServerTime FlexTime             `json:"server_time"`
		}
		if err := c.doJSON(ctx, cred, http.MethodGet, "/canvases?"+q.Encode(), nil, &resp); err != nil {
			return nil, err
		}
		all = append(all, resp.Items...)
		next := strings.TrimSpace(resp.NextCursor)
		if !resp.HasMore || next == "" {
			break
		}
		if _, dup := seenCursors[next]; dup {
			break
		}
		seenCursors[next] = struct{}{}
		cursor = next
	}
	return all, nil
}

func (c *Client) GetCanvas(ctx context.Context, cred Credential, canvasID string) (CloudCanvasDetail, error) {
	var detail CloudCanvasDetail
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID))
	if err := c.doJSON(ctx, cred, http.MethodGet, rel, nil, &detail); err != nil {
		return CloudCanvasDetail{}, err
	}
	return detail, nil
}

func (c *Client) PutCanvas(ctx context.Context, cred Credential, canvasID string, payload PutCanvasRequest) (PutCanvasResponse, error) {
	var resp PutCanvasResponse
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID))
	if err := c.doJSON(ctx, cred, http.MethodPut, rel, payload, &resp); err != nil {
		return PutCanvasResponse{}, err
	}
	return resp, nil
}

func (c *Client) DeleteCanvas(ctx context.Context, cred Credential, canvasID string, baseRevision int64) error {
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID))
	if baseRevision > 0 {
		rel += "?base_revision=" + strconv.FormatInt(baseRevision, 10)
	}
	return c.doJSON(ctx, cred, http.MethodDelete, rel, nil, nil)
}

func (c *Client) PurgeTrash(ctx context.Context, cred Credential) (TrashPurgeResult, error) {
	var resp TrashPurgeResult
	if err := c.doJSON(ctx, cred, http.MethodPost, "/trash/purge", nil, &resp); err != nil {
		return TrashPurgeResult{}, err
	}
	return resp, nil
}

func (c *Client) ListRevisions(ctx context.Context, cred Credential, canvasID string, limit int) ([]SyncRevisionSummary, error) {
	if limit <= 0 {
		limit = 20
	}
	var resp struct {
		CanvasID string                `json:"canvas_id"`
		Items    []SyncRevisionSummary `json:"items"`
	}
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID)) + "/revisions?limit=" + strconv.Itoa(limit)
	if err := c.doJSON(ctx, cred, http.MethodGet, rel, nil, &resp); err != nil {
		return nil, err
	}
	return resp.Items, nil
}

func (c *Client) GetRevision(ctx context.Context, cred Credential, canvasID string, rev int64) (SyncRevisionDetail, error) {
	var detail SyncRevisionDetail
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID)) + "/revisions/" + strconv.FormatInt(rev, 10)
	if err := c.doJSON(ctx, cred, http.MethodGet, rel, nil, &detail); err != nil {
		return SyncRevisionDetail{}, err
	}
	return detail, nil
}

func isStrippedCOSUploadHeader(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "host", "content-length", "authorization", "proxy-authorization", "cookie":
		return true
	default:
		return false
	}
}

// UploadBlob streams file contents directly to a validated COS presigned PUT
// URL without buffering the file in memory or sending any Authorization headers.
func (c *Client) UploadBlob(ctx context.Context, uploadURL string, headers map[string]string, file *os.File, sizeBytes int64, fallbackMimeType string) error {
	return c.UploadBlobProgress(ctx, uploadURL, headers, file, sizeBytes, fallbackMimeType, nil)
}

// UploadBlobProgress is UploadBlob plus an optional callback that receives the
// number of bytes handed to the network layer as the body streams out.
func (c *Client) UploadBlobProgress(ctx context.Context, uploadURL string, headers map[string]string, file *os.File, sizeBytes int64, fallbackMimeType string, onBytes func(int64)) error {
	if _, err := c.validateCOSPresignedURL(ctx, uploadURL); err != nil {
		return err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("重置上传素材读取位置失败: %w", err)
	}
	var body io.Reader = file
	if onBytes != nil {
		body = &countingReader{r: file, onBytes: onBytes}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, strings.TrimSpace(uploadURL), body)
	if err != nil {
		return fmt.Errorf("构造素材上传请求失败: %w", err)
	}
	outbound.ApplyDefaultOutboundHeaders(req)
	req.ContentLength = sizeBytes
	hasContentType := false
	for k, v := range headers {
		if isStrippedCOSUploadHeader(k) {
			continue
		}
		if strings.EqualFold(k, "Content-Type") {
			hasContentType = true
		}
		req.Header.Set(k, v)
	}
	if !hasContentType && strings.TrimSpace(fallbackMimeType) != "" {
		req.Header.Set("Content-Type", strings.TrimSpace(fallbackMimeType))
	}
	resp, err := c.blobClient.Do(req)
	if err != nil {
		return &kernel.AppError{
			Status:    http.StatusBadGateway,
			Code:      http.StatusBadGateway,
			Reason:    "sync_blob_upload_failed",
			Message:   "上传素材到云端对象存储失败，请重试",
			Retryable: true,
			Cause:     err,
		}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		retryable := resp.StatusCode >= 500 || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusTooManyRequests
		return &kernel.AppError{
			Status:    http.StatusBadGateway,
			Code:      http.StatusBadGateway,
			Reason:    "sync_blob_upload_failed",
			Message:   fmt.Sprintf("云端对象存储拒绝素材上传（HTTP %d）", resp.StatusCode),
			Retryable: retryable,
		}
	}
	return nil
}

// DownloadBlobVerified validates the presigned COS URL, streams the object into
// a temporary file, computes its SHA-256 on the fly, and refuses to succeed if
// the digest does not match expectedSHA256.
func (c *Client) DownloadBlobVerified(ctx context.Context, downloadURL, expectedSHA256 string, maxBytes int64, tempDir string) (tempPath string, written int64, returnErr error) {
	return c.DownloadBlobVerifiedProgress(ctx, downloadURL, expectedSHA256, maxBytes, tempDir, nil)
}

// DownloadBlobVerifiedProgress is DownloadBlobVerified plus an optional
// callback that receives the number of bytes written as the object streams in.
func (c *Client) DownloadBlobVerifiedProgress(ctx context.Context, downloadURL, expectedSHA256 string, maxBytes int64, tempDir string, onBytes func(int64)) (tempPath string, written int64, returnErr error) {
	expected := strings.ToLower(strings.TrimSpace(expectedSHA256))
	if !isValidSHA256Hex(expected) {
		return "", 0, &kernel.AppError{
			Status:  http.StatusBadGateway,
			Code:    http.StatusBadGateway,
			Reason:  ReasonIntegrityFailed,
			Message: "云端素材摘要格式无效",
		}
	}
	if _, err := c.validateCOSPresignedURL(ctx, downloadURL); err != nil {
		return "", 0, err
	}
	if tempDir != "" {
		if err := os.MkdirAll(tempDir, 0o750); err != nil {
			return "", 0, fmt.Errorf("创建云同步临时目录失败: %w", err)
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSpace(downloadURL), nil)
	if err != nil {
		return "", 0, fmt.Errorf("构造素材下载请求失败: %w", err)
	}
	outbound.ApplyDefaultOutboundHeaders(req)
	resp, err := c.blobClient.Do(req)
	if err != nil {
		return "", 0, &kernel.AppError{
			Status:    http.StatusBadGateway,
			Code:      http.StatusBadGateway,
			Reason:    "sync_blob_download_failed",
			Message:   "从云端下载素材失败，请检查网络后重试",
			Retryable: true,
			Cause:     err,
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		retryable := resp.StatusCode >= 500 || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusTooManyRequests
		return "", 0, &kernel.AppError{
			Status:    http.StatusBadGateway,
			Code:      http.StatusBadGateway,
			Reason:    "sync_blob_download_failed",
			Message:   fmt.Sprintf("云端素材下载失败（HTTP %d）", resp.StatusCode),
			Retryable: retryable,
		}
	}

	tmp, err := os.CreateTemp(tempDir, "beeftv-sync-dl-*")
	if err != nil {
		return "", 0, fmt.Errorf("创建临时下载文件失败: %w", err)
	}
	tempPath = tmp.Name()
	defer func() {
		if returnErr != nil {
			_ = tmp.Close()
			_ = os.Remove(tempPath)
			tempPath = ""
		}
	}()

	hasher := sha256.New()
	var reader io.Reader = resp.Body
	if maxBytes > 0 {
		reader = io.LimitReader(resp.Body, maxBytes+1)
	}
	sinks := []io.Writer{tmp, hasher}
	if onBytes != nil {
		sinks = append(sinks, countingWriter(onBytes))
	}
	written, err = io.Copy(io.MultiWriter(sinks...), reader)
	if err != nil {
		return "", 0, &kernel.AppError{
			Status:    http.StatusBadGateway,
			Code:      http.StatusBadGateway,
			Reason:    "sync_blob_download_failed",
			Message:   "下载云端素材中断，请重试",
			Retryable: true,
			Cause:     err,
		}
	}
	if maxBytes > 0 && written > maxBytes {
		return "", 0, &kernel.AppError{
			Status:  http.StatusBadGateway,
			Code:    http.StatusBadGateway,
			Reason:  ReasonIntegrityFailed,
			Message: "云端素材大小超出允许上限",
		}
	}
	if err := tmp.Close(); err != nil {
		return "", 0, fmt.Errorf("关闭临时下载文件失败: %w", err)
	}
	actual := hex.EncodeToString(hasher.Sum(nil))
	if actual != expected {
		return "", 0, &kernel.AppError{
			Status:  http.StatusBadGateway,
			Code:    http.StatusBadGateway,
			Reason:  ReasonIntegrityFailed,
			Message: fmt.Sprintf("云端素材校验失败：期望 %s，实际 %s", expected[:12], actual[:12]),
		}
	}
	return tempPath, written, nil
}

func (c *Client) GetPreferences(ctx context.Context, cred Credential) (RemotePreferencesResponse, error) {
	var out RemotePreferencesResponse
	// Preferences are strictly personal account-level; never forward a team selector.
	if err := c.doJSON(ctx, cred.WithTeam(""), http.MethodGet, "/preferences", nil, &out); err != nil {
		return RemotePreferencesResponse{}, err
	}
	return out, nil
}

func (c *Client) PutPreferences(ctx context.Context, cred Credential, req PutPreferencesRequest) (RemotePreferencesResponse, error) {
	var out RemotePreferencesResponse
	if err := c.doJSON(ctx, cred.WithTeam(""), http.MethodPut, "/preferences", req, &out); err != nil {
		return RemotePreferencesResponse{}, err
	}
	return out, nil
}

func (c *Client) ListCanvasSessions(ctx context.Context, cred Credential, canvasID string, includePayload bool) ([]RemoteCanvasSessionItem, error) {
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID)) + "/sessions"
	if includePayload {
		rel += "?include_payload=1"
	}
	var out RemoteCanvasSessionListResponse
	if err := c.doJSON(ctx, cred, http.MethodGet, rel, nil, &out); err != nil {
		return nil, err
	}
	return out.Items, nil
}

func (c *Client) PutCanvasSession(ctx context.Context, cred Credential, canvasID, sessionID string, req PutCanvasSessionRequest) (RemoteCanvasSessionItem, error) {
	rel := "/canvases/" + url.PathEscape(strings.TrimSpace(canvasID)) + "/sessions/" + url.PathEscape(strings.TrimSpace(sessionID))
	var out RemoteCanvasSessionItem
	if err := c.doJSON(ctx, cred, http.MethodPut, rel, req, &out); err != nil {
		return RemoteCanvasSessionItem{}, err
	}
	return out, nil
}
