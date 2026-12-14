package beeftv

import (
	"encoding/json"
	"strings"
	"time"
)

const (
	StateDisconnected    = "disconnected"
	StateConnecting      = "connecting"
	StateConnectionError = "connection_error"
	StatePending         = "pending"
	StateConnected       = "connected"
	StateExpired         = "expired"
	StateCancelled       = "cancelled"
	StateRejected        = "rejected"
	StateStoreError      = "store_error"
	StateCatalogFailed   = "catalog_failed"
	StateRevoked         = "revoked"
	BalanceUnknown       = "unknown"
	BalanceZero          = "zero"
	BalanceAvailable     = "available"
	CatalogETagHeader    = "X-BeefTV-Catalog-ETag"
	TeamIDHeader         = "X-BeefTV-Team-ID"
	connectionSchema     = 1
	connectionStoreFile  = "beeftv-connection.json"
)

type Account struct {
	ID          wireID `json:"id"`
	Username    string `json:"username,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
	Email       string `json:"email,omitempty"`
}

// TeamSpaceSummary describes one Studio team workspace the connected user belongs to.
// Role-based privacy is strictly preserved: BalanceCNY is populated ONLY when the server
// sent it (active owner/admin), never synthesized for regular members or frozen admins.
type TeamSpaceSummary struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	Status            string `json:"status"`
	Role              string `json:"role"`
	MemberStatus      string `json:"memberStatus"`
	PoolHasBalance    bool   `json:"poolHasBalance"`
	BalanceCNY        string `json:"balanceCny,omitempty"`
	LimitMode         string `json:"limitMode,omitempty"`
	HasLimit          bool   `json:"hasLimit,omitempty"`
	SpendLimitCNY     string `json:"spendLimitCny,omitempty"`
	RemainingLimitCNY string `json:"remainingLimitCny,omitempty"`
	MonthUsedCNY      string `json:"monthUsedCny,omitempty"`
	TotalUsedCNY      string `json:"totalUsedCny,omitempty"`
	UsageMonth        string `json:"usageMonth,omitempty"`
	SeatUsed          int    `json:"seatUsed,omitempty"`
	SeatLimit         int    `json:"seatLimit,omitempty"`
	PlanCode          string `json:"planCode,omitempty"`
	MembershipActive  bool   `json:"membershipActive,omitempty"`
}

type Summary struct {
	State           string   `json:"state"`
	UserCode        string   `json:"userCode,omitempty"`
	VerificationURI string   `json:"verificationUri,omitempty"`
	ExpiresAt       string   `json:"expiresAt,omitempty"`
	Account         *Account `json:"account,omitempty"`
	KeyName         string   `json:"keyName,omitempty"`
	TokenID         string   `json:"tokenId,omitempty"`
	Market          string   `json:"market,omitempty"`
	WalletURL       string   `json:"walletUrl,omitempty"`
	Balance         string   `json:"balance,omitempty"`
	BalanceCNY      string   `json:"balanceCny,omitempty"`
	ActiveTeamID    string   `json:"activeTeamId,omitempty"`
	ActiveTeamName  string   `json:"activeTeamName,omitempty"`
	// ActiveTeamInvalidReason is non-empty when the user previously selected a team space
	// that is now unavailable (removed / disabled / frozen). The client never silently falls
	// back to the personal wallet; the UI surfaces this reason with an explicit switch-back action.
	ActiveTeamInvalidReason string             `json:"activeTeamInvalidReason,omitempty"`
	Teams                   []TeamSpaceSummary `json:"teams,omitempty"`
	CatalogFailed           bool               `json:"catalogFailed,omitempty"`
	// CatalogConfigRevision shares the monotonic revision space of local-model-config.json
	// (advanced only when a managed catalog write changes config); do not add a parallel counter.
	CatalogConfigRevision int64  `json:"catalogConfigRevision,omitempty"`
	CatalogSyncing        bool   `json:"catalogSyncing,omitempty"`
	ErrorReason           string `json:"errorReason,omitempty"`
	ConnectedAt           string `json:"connectedAt,omitempty"`
	CredentialRef         string `json:"credentialRef,omitempty"`
	HasCredential         bool   `json:"hasCredential"`
}

type Credential struct {
	APIKey       string
	BaseURL      string
	AccountID    string
	AccountEmail string
	TokenID      string
	KeyName      string
	ActiveTeamID string
}

// AccountLabel returns the user-facing account label (email first, falling back
// to display name or username), matching the frontend account bar convention.
func AccountLabel(account *Account) string {
	if account == nil {
		return ""
	}
	for _, candidate := range []string{account.Email, account.DisplayName, account.Username} {
		if trimmed := strings.TrimSpace(candidate); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

type CatalogModel struct {
	ID                       string          `json:"id"`
	DisplayName              string          `json:"displayName,omitempty"`
	ModelType                string          `json:"modelType,omitempty"`
	SupportedEndpointTypes   []string        `json:"supportedEndpointTypes,omitempty"`
	InputModalities          []string        `json:"inputModalities,omitempty"`
	ReasoningEfforts         []string        `json:"reasoningEfforts,omitempty"`
	ImageCapabilities        json.RawMessage `json:"imageCapabilities,omitempty"`
	ImageCapabilitiesVersion string          `json:"imageCapabilitiesVersion,omitempty"`
	VideoCapabilities        json.RawMessage `json:"videoCapabilities,omitempty"`
	VideoCapabilitiesVersion string          `json:"videoCapabilitiesVersion,omitempty"`
	VideoPricing             json.RawMessage `json:"videoPricing,omitempty"`
	// Pricing is this model's row in the public price catalog, when it was read.
	Pricing                  json.RawMessage            `json:"pricing,omitempty"`
	MediaCapabilities        map[string]MediaCapability `json:"mediaCapabilities,omitempty"`
	MediaCapabilitiesVersion string                     `json:"mediaCapabilitiesVersion,omitempty"`
}

type persistedDevice struct {
	DeviceCode              string `json:"deviceCode"`
	UserCode                string `json:"userCode"`
	VerificationURI         string `json:"verificationUri"`
	VerificationURIComplete string `json:"verificationUriComplete"`
	IntervalSeconds         int    `json:"intervalSeconds"`
	ExpiresAt               string `json:"expiresAt"`
}

type persistedState struct {
	QuotaPerUnit            int64            `json:"quotaPerUnit,omitempty"`
	AuthorizationOrigin     string           `json:"authorizationOrigin,omitempty"`
	SchemaVersion           int              `json:"schemaVersion"`
	Status                  string           `json:"status"`
	Device                  *persistedDevice `json:"device,omitempty"`
	EncryptedAPIKey         string           `json:"encryptedApiKey,omitempty"`
	ProviderBaseURL         string           `json:"providerBaseUrl,omitempty"`
	Market                  string           `json:"market,omitempty"`
	Group                   string           `json:"group,omitempty"`
	Account                 *Account         `json:"account,omitempty"`
	KeyName                 string           `json:"keyName,omitempty"`
	TokenID                 string           `json:"tokenId,omitempty"`
	Acked                   bool             `json:"acked"`
	CatalogOK               bool             `json:"catalogOk"`
	CatalogConfigRevision   int64            `json:"catalogConfigRevision,omitempty"`
	CatalogETag             string           `json:"catalogEtag,omitempty"`
	CatalogSyncedAt         string           `json:"catalogSyncedAt,omitempty"`
	CatalogClientVersion    string           `json:"catalogClientVersion,omitempty"`
	AssistantDefaultPending bool             `json:"assistantDefaultPending,omitempty"`
	Balance                 string             `json:"balance,omitempty"`
	BalanceCNY              string             `json:"balanceCny,omitempty"`
	ActiveTeamID            string             `json:"activeTeamId,omitempty"`
	ActiveTeamName          string             `json:"activeTeamName,omitempty"`
	Teams                   []TeamSpaceSummary `json:"teams,omitempty"`
	TeamsSynced             bool               `json:"teamsSynced,omitempty"`
	LastError               string             `json:"lastError,omitempty"`
	ConnectedAt             string           `json:"connectedAt,omitempty"`
	UpdatedAt               string           `json:"updatedAt,omitempty"`
}

func (s persistedState) hasCredential() bool {
	return strings.TrimSpace(s.EncryptedAPIKey) != ""
}

func parseTime(value string) time.Time {
	if value == "" {
		return time.Time{}
	}
	if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
		return parsed
	}
	parsed, _ := time.Parse(time.RFC3339, value)
	return parsed
}
