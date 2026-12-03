package diagnostics

import (
	"net/url"
	"strings"

	"infinite-canvas/backend/internal/assistantmcp"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/desktopnet"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/plugins"
)

// BeefTVStatusProvider exposes safe official compute connection/catalog status.
type BeefTVStatusProvider interface {
	DiagnosticStatus() beeftv.DiagnosticSummary
}

// PluginSnapshotProvider exposes installed plugin metadata without secrets.
type PluginSnapshotProvider interface {
	Plugins() []plugins.View
}

type ecosystemStore interface {
	DiagnosticLocalMounts(userID string) ([]model.LocalMount, error)
	DiagnosticMandateCounts(userID string) (map[string]int, error)
}

type NetworkAccountSummary struct {
	ProxyPreference    string `json:"proxyPreference"`
	ProxyEffectiveMode string `json:"proxyEffectiveMode"`
	AutoConfigOnly     bool   `json:"autoConfigOnly,omitempty"`
	BeefTVState        string `json:"beeftvState,omitempty"`
	BeefTVOriginHost   string `json:"beeftvOriginHost,omitempty"`
	CatalogFailed      bool   `json:"catalogFailed,omitempty"`
	CatalogSyncedAt    string `json:"catalogSyncedAt,omitempty"`
	CatalogErrorCode   string `json:"catalogErrorCode,omitempty"`
}

type EcosystemSummary struct {
	MCPServers  []EcosystemMCPSummary `json:"mcpServers,omitempty"`
	Plugins     []EcosystemPlugin     `json:"plugins,omitempty"`
	LocalMounts *EcosystemLocalMounts `json:"localMounts,omitempty"`
	Mandates    *EcosystemMandates    `json:"mandates,omitempty"`
}

type EcosystemMCPSummary struct {
	Name           string `json:"name"`
	Transport      string `json:"transport,omitempty"`
	Enabled        bool   `json:"enabled"`
	ApprovalPolicy string `json:"approvalPolicy,omitempty"`
	TimeoutSec     int    `json:"timeoutSec,omitempty"`
}

type EcosystemPlugin struct {
	ID        string `json:"id"`
	Version   string `json:"version,omitempty"`
	Source    string `json:"source,omitempty"`
	Status    string `json:"status,omitempty"`
	ErrorCode string `json:"errorCode,omitempty"`
}

type EcosystemLocalMounts struct {
	Count          int      `json:"count"`
	TotalItems     int64    `json:"totalItems"`
	FailedCount    int      `json:"failedCount,omitempty"`
	ScanErrorCodes []string `json:"scanErrorCodes,omitempty"`
}

type EcosystemMandates struct {
	ActiveCount    int `json:"activeCount"`
	ExhaustedCount int `json:"exhaustedCount,omitempty"`
	RevokedCount   int `json:"revokedCount,omitempty"`
	ExpiredCount   int `json:"expiredCount,omitempty"`
}

func buildNetworkAccountSummary(provider BeefTVStatusProvider) *NetworkAccountSummary {
	status := desktopnet.ConfigurationStatus()
	out := &NetworkAccountSummary{
		ProxyPreference:    string(status.Preference),
		ProxyEffectiveMode: status.Mode,
		AutoConfigOnly:     status.AutoConfigOnly,
	}
	if provider == nil {
		return out
	}
	info := provider.DiagnosticStatus()
	out.BeefTVState = sanitizeIdentifier(info.State)
	out.BeefTVOriginHost = sanitizeHostOnly(info.OriginHost)
	out.CatalogFailed = info.CatalogFailed
	out.CatalogSyncedAt = redactText(info.CatalogSyncedAt, 80)
	out.CatalogErrorCode = classifyBeefTVErrorCode(info.ErrorReason)
	return out
}

func isCertificateTimeFailureText(value string) bool {
	if strings.TrimSpace(value) == "" {
		return false
	}
	return beeftv.IsCertificateTimeText(value) ||
		strings.Contains(value, beeftv.CertificateTimeHint) ||
		strings.Contains(value, "电脑系统日期或时间")
}

func classifyBeefTVErrorCode(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	switch {
	case isCertificateTimeFailureText(trimmed):
		return "clock_skew_or_cert_time"
	case strings.Contains(trimmed, "模型列表") || strings.Contains(lower, "catalog"):
		return "catalog_fetch_failed"
	case strings.Contains(trimmed, "失效") || strings.Contains(lower, "revoked") || strings.Contains(lower, "expired"):
		return "connection_revoked"
	case strings.Contains(trimmed, "保存连接") || strings.Contains(trimmed, "读取已保存"):
		return "connection_store_failed"
	case strings.Contains(trimmed, "其他连接方式"):
		return "retrying_route"
	case strings.Contains(trimmed, "连接确认失败"):
		return "connection_ack_failed"
	case strings.Contains(trimmed, "正在连接") || strings.Contains(trimmed, "正在完成连接确认"):
		return "connecting"
	default:
		return classifySafeErrorCode(trimmed)
	}
}

func (s *Service) collectEcosystemEvidence(userID string, collected *collection) {
	if s == nil || collected == nil {
		return
	}
	summary := &EcosystemSummary{}
	hasAny := false
	partialReason := ""

	if strings.TrimSpace(s.dataDir) != "" {
		servers, err := assistantmcp.NewStore(s.dataDir).ListViews()
		if err != nil {
			partialReason = "mcp_store_unavailable"
		} else if len(servers) > 0 {
			hasAny = true
			for _, srv := range servers {
				if len(summary.MCPServers) >= 32 {
					break
				}
				name := sanitizeIdentifier(srv.Name)
				if name == "" {
					continue
				}
				summary.MCPServers = append(summary.MCPServers, EcosystemMCPSummary{
					Name:           name,
					Transport:      sanitizeIdentifier(srv.Transport),
					Enabled:        srv.Enabled,
					ApprovalPolicy: sanitizeIdentifier(srv.ApprovalPolicy),
					TimeoutSec:     boundedInt(srv.TimeoutSec, 0, 3600),
				})
			}
		}
	}

	if s.plugins != nil {
		views := s.plugins.Plugins()
		if len(views) > 0 {
			hasAny = true
			for _, view := range views {
				if len(summary.Plugins) >= 64 {
					break
				}
				id := sanitizeIdentifier(view.Manifest.ID)
				if id == "" {
					continue
				}
				summary.Plugins = append(summary.Plugins, EcosystemPlugin{
					ID:        id,
					Version:   sanitizeIdentifier(view.Manifest.Version),
					Source:    sanitizeIdentifier(view.Source),
					Status:    sanitizeIdentifier(view.Status),
					ErrorCode: classifySafeErrorCode(view.Error),
				})
			}
		}
	}

	if store, ok := s.store.(ecosystemStore); ok {
		mounts, mountErr := store.DiagnosticLocalMounts(userID)
		if mountErr != nil {
			partialReason = "local_mounts_unavailable"
		} else if len(mounts) > 0 {
			hasAny = true
			mSummary := &EcosystemLocalMounts{Count: len(mounts)}
			seen := map[string]bool{}
			for _, row := range mounts {
				mSummary.TotalItems += boundedInt64(row.ItemCount, 0, 100_000_000)
				if strings.TrimSpace(row.LastScanError) != "" {
					mSummary.FailedCount++
					code := classifySafeErrorCode(row.LastScanError)
					if code != "" && !seen[code] && len(mSummary.ScanErrorCodes) < 16 {
						seen[code] = true
						mSummary.ScanErrorCodes = append(mSummary.ScanErrorCodes, code)
					}
				}
			}
			summary.LocalMounts = mSummary
		}

		counts, mandateErr := store.DiagnosticMandateCounts(userID)
		if mandateErr != nil {
			partialReason = "mandates_unavailable"
		} else if len(counts) > 0 {
			hasAny = true
			summary.Mandates = &EcosystemMandates{
				ActiveCount:    boundedInt(counts[model.MandateStatusActive], 0, 10000),
				ExhaustedCount: boundedInt(counts[model.MandateStatusExhausted], 0, 10000),
				RevokedCount:   boundedInt(counts[model.MandateStatusRevoked], 0, 10000),
				ExpiredCount:   boundedInt(counts[model.MandateStatusExpired], 0, 10000),
			}
		}
	}

	if hasAny {
		collected.Ecosystem = summary
	}
	if partialReason != "" {
		records := 0
		if hasAny {
			records = 1
		}
		collected.Collectors["ecosystem"] = CollectorCoverage{Status: "partial", Scope: "workspace", Reason: partialReason, Records: records}
		return
	}
	if hasAny {
		collected.setCoverage("ecosystem", 1, 0, nil)
	}
}

func classifySafeErrorCode(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	switch {
	case strings.Contains(lower, "permission") || strings.Contains(lower, "denied") || strings.Contains(lower, "权限"):
		return "permission_denied"
	case strings.Contains(lower, "not exist") || strings.Contains(lower, "no such file") || strings.Contains(lower, "不存在") || strings.Contains(lower, "缺失"):
		return "path_not_found"
	case strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline") || strings.Contains(lower, "超时"):
		return "timeout"
	case strings.Contains(lower, "manifest") || strings.Contains(lower, "json") || strings.Contains(lower, "格式") || strings.Contains(lower, "解析"):
		return "invalid_manifest"
	case strings.Contains(lower, "signature") || strings.Contains(lower, "sha256") || strings.Contains(lower, "校验") || strings.Contains(lower, "哈希"):
		return "integrity_check_failed"
	case strings.Contains(lower, "incompatible") || strings.Contains(lower, "version") || strings.Contains(lower, "版本"):
		return "version_incompatible"
	case strings.Contains(lower, "symlink") || strings.Contains(lower, "符号链接") || strings.Contains(lower, "越界"):
		return "path_boundary_blocked"
	default:
		return "error_present"
	}
}

func sanitizeHostOnly(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	if strings.Contains(value, "://") {
		if parsed, err := url.Parse(value); err == nil {
			value = parsed.Hostname()
		} else {
			return ""
		}
	}
	if idx := strings.IndexAny(value, "/:?#"); idx >= 0 {
		value = value[:idx]
	}
	return sanitizeIdentifier(strings.ToLower(value))
}
