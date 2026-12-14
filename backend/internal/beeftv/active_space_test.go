package beeftv

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestSetActiveSpaceAndInvalidTeamHandling(t *testing.T) {
	var teamStatus atomic.Value
	var memberStatus atomic.Value
	var includeTeam atomic.Bool
	teamStatus.Store("active")
	memberStatus.Store("active")
	includeTeam.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/beeftv/connection":
			teams := []any{}
			if includeTeam.Load() {
				teams = append(teams, map[string]any{
					"team": map[string]any{
						"id":               "team_studio_01",
						"name":             "后期制作组",
						"status":           teamStatus.Load().(string),
						"pool_has_balance": true,
						"quota":            50000000,
						"balance_cny":      "100.00",
						"seat_used":        2,
					},
					"my_role": "owner",
					"my_member": map[string]any{
						"role":                  "owner",
						"status":                memberStatus.Load().(string),
						"limit_mode":            "unlimited",
						"has_limit":             false,
						"month_used_cny":        "12.50",
						"total_used_cny":        "25.00",
						"usage_month":           "2026-12",
					},
					"membership": map[string]any{
						"plan_code":  "studio",
						"status":     "active",
						"seat_limit": 5,
						"is_active":  true,
					},
				})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"market":         "enterprise",
				"account":        map[string]any{"id": 42, "username": "sunny", "display_name": "Sunny", "email": "sunny@beeftv.cn"},
				"token_id":       7,
				"key_name":       "BeefTV - Mac",
				"balance_cny":    "88.00",
				"quota":          44000000,
				"quota_per_unit": 500000,
				"teams":          teams,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dataDir := t.TempDir()
	encrypted, err := encryptSecret(dataDir, "sk-test-token")
	if err != nil {
		t.Fatalf("encryptSecret: %v", err)
	}
	svc, err := New(Options{
		DataDir:    dataDir,
		Origin:     srv.URL,
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer svc.Close()

	svc.mu.Lock()
	svc.state = persistedState{
		SchemaVersion:       connectionSchema,
		Status:              StateConnected,
		AuthorizationOrigin: srv.URL,
		ProviderBaseURL:     srv.URL,
		EncryptedAPIKey:     encrypted,
		Account:             &Account{ID: "42", Username: "sunny", DisplayName: "Sunny", Email: "sunny@beeftv.cn"},
		TokenID:             "7",
		Acked:               true,
		CatalogOK:           true,
	}
	if err := svc.persistState(svc.state); err != nil {
		svc.mu.Unlock()
		t.Fatalf("persistState: %v", err)
	}
	svc.mu.Unlock()

	// 1. RefreshBalance fetches teams and keeps default Personal Space.
	summary, err := svc.RefreshBalance(context.Background())
	if err != nil {
		t.Fatalf("RefreshBalance: %v", err)
	}
	if summary.ActiveTeamID != "" {
		t.Fatalf("expected default personal space, got %q", summary.ActiveTeamID)
	}
	if len(summary.Teams) != 1 || summary.Teams[0].ID != "team_studio_01" || summary.Teams[0].BalanceCNY != "100.00" {
		t.Fatalf("unexpected teams: %+v", summary.Teams)
	}

	// 2. Switch to Studio team space -> persisted across restarts and returned on Resolve().
	summary, err = svc.SetActiveSpace(context.Background(), "team_studio_01")
	if err != nil {
		t.Fatalf("SetActiveSpace(team): %v", err)
	}
	if summary.ActiveTeamID != "team_studio_01" || summary.ActiveTeamName != "后期制作组" || summary.ActiveTeamInvalidReason != "" {
		t.Fatalf("unexpected switched summary: %+v", summary)
	}
	cred, err := svc.Resolve()
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if cred.ActiveTeamID != "team_studio_01" || svc.ManagedActiveTeamID() != "team_studio_01" {
		t.Fatalf("expected ActiveTeamID=team_studio_01, got cred=%q managed=%q", cred.ActiveTeamID, svc.ManagedActiveTeamID())
	}

	// Re-open service from disk -> active team persists.
	reloaded, err := New(Options{DataDir: dataDir, Origin: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("reloaded New: %v", err)
	}
	defer reloaded.Close()
	if reloaded.ActiveTeamID() != "team_studio_01" {
		t.Fatalf("expected reloaded ActiveTeamID=team_studio_01, got %q (file=%s)", reloaded.ActiveTeamID(), filepath.Join(dataDir, connectionStoreFile))
	}

	// 3. Member frozen remotely -> RefreshBalance MUST NOT silently clear ActiveTeamID; it must flag ActiveTeamInvalidReason="frozen".
	memberStatus.Store("frozen")
	summary, err = svc.RefreshBalance(context.Background())
	if err != nil {
		t.Fatalf("RefreshBalance(frozen): %v", err)
	}
	if summary.ActiveTeamID != "team_studio_01" {
		t.Fatalf("must never silently clear activeTeamId on freeze, got %q", summary.ActiveTeamID)
	}
	if summary.ActiveTeamInvalidReason != "frozen" {
		t.Fatalf("expected ActiveTeamInvalidReason=frozen, got %q", summary.ActiveTeamInvalidReason)
	}

	// 4. Member removed remotely -> still never silently clears ActiveTeamID; flags "removed".
	includeTeam.Store(false)
	summary, err = svc.RefreshBalance(context.Background())
	if err != nil {
		t.Fatalf("RefreshBalance(removed): %v", err)
	}
	if summary.ActiveTeamID != "team_studio_01" || summary.ActiveTeamInvalidReason != "removed" {
		t.Fatalf("expected removed active team preserved with invalidReason=removed, got id=%q reason=%q", summary.ActiveTeamID, summary.ActiveTeamInvalidReason)
	}

	// 5. Explicit switch back to Personal Space clears ActiveTeamID cleanly.
	summary, err = svc.SetActiveSpace(context.Background(), "")
	if err != nil {
		t.Fatalf("SetActiveSpace(personal): %v", err)
	}
	if summary.ActiveTeamID != "" || summary.ActiveTeamInvalidReason != "" {
		t.Fatalf("expected clean personal space after switch back, got %+v", summary)
	}
}

func TestMediaClientTeamHeaderAttachOnlyOnBillableMutations(t *testing.T) {
	// Include a pre-populated X-BeefTV-Team-ID inside Headers (simulating a frozen
	// mediaattempt wire.Header) to prove read-only GETs, estimates, cancels, and
	// aborts strip it unconditionally instead of leaking it to the server.
	c := &MediaClient{
		BaseURL:       "http://127.0.0.1:18080/v1",
		APIKey:        "sk-test",
		TeamID:        "team_alpha",
		Headers:       http.Header{TeamIDHeader: {"team_stale_wire"}},
		AllowHTTPTest: true,
	}
	ctx := context.Background()

	for _, tc := range []struct {
		method string
		path   string
		body   any
		want   string
	}{
		{http.MethodPost, "/media/tasks", map[string]any{"model": "seedream"}, "team_alpha"},
		{http.MethodPost, "/media/uploads", map[string]any{"size": 100}, "team_alpha"},
		{http.MethodGet, "/models", nil, ""},
		{http.MethodGet, "/media/tasks/ref_1", nil, ""},
		{http.MethodPost, "/pricing/estimate", map[string]any{}, ""},
		{http.MethodPost, "/media-upscale/estimate", map[string]any{}, ""},
		{http.MethodPost, "/video-subtitle-erase/estimate", map[string]any{}, ""},
		{http.MethodPost, "/media-upscale/tasks/up_1/cancel", map[string]any{}, ""},
		{http.MethodPost, "/video-subtitle-erase/tasks/se_1/cancel", map[string]any{}, ""},
		{http.MethodPost, "/media/uploads/abort", map[string]any{"uploadId": "u1"}, ""},
	} {
		req, err := c.request(ctx, tc.method, tc.path, tc.body)
		if err != nil {
			t.Fatalf("%s %s: %v", tc.method, tc.path, err)
		}
		if got := req.Header.Get(TeamIDHeader); got != tc.want {
			t.Fatalf("%s %s header = %q, want %q", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestNormalizeConnectionTeamsPrivacySignedDebtAndFailClosedStatus(t *testing.T) {
	negQuota := int64(-6250000)
	posQuota := int64(250000000)
	entries := []connectionTeamEntry{
		// 1. Active owner with negative debt -> signed "-12.50" preserved
		func() connectionTeamEntry {
			var e connectionTeamEntry
			e.Team.ID = "team_owner_debt"
			e.Team.Name = "负债制作组"
			e.Team.Status = "active"
			e.Team.Quota = &negQuota
			e.MyRole = "owner"
			e.MyMember.Role = "owner"
			e.MyMember.Status = "active"
			return e
		}(),
		// 2. Regular member even if wire erroneously includes quota/balance_cny -> NEVER exposed
		func() connectionTeamEntry {
			var e connectionTeamEntry
			e.Team.ID = "team_member"
			e.Team.Name = "成员制作组"
			e.Team.Status = "active"
			e.Team.Quota = &posQuota
			e.Team.BalanceCNY = "500.00"
			e.MyRole = "member"
			e.MyMember.Role = "member"
			e.MyMember.Status = "active"
			e.MyMember.HasLimit = false
			e.MyMember.SpendLimitCNY = "0.00"
			return e
		}(),
		// 3. Frozen admin -> NEVER exposed balance_cny
		func() connectionTeamEntry {
			var e connectionTeamEntry
			e.Team.ID = "team_frozen_admin"
			e.Team.Name = "冻结管理员组"
			e.Team.Status = "active"
			e.Team.Quota = &posQuota
			e.Team.BalanceCNY = "500.00"
			e.MyRole = "admin"
			e.MyMember.Role = "admin"
			e.MyMember.Status = "frozen"
			return e
		}(),
		// 4. Missing statuses -> fail closed as "unknown", NOT "active"
		func() connectionTeamEntry {
			var e connectionTeamEntry
			e.Team.ID = "team_unknown_status"
			e.Team.Name = "未知状态组"
			e.MyRole = "owner"
			return e
		}(),
	}
	teams := normalizeConnectionTeams(entries, 500000)
	if len(teams) != 4 {
		t.Fatalf("expected 4 normalized teams, got %d", len(teams))
	}
	if teams[0].BalanceCNY != "-12.50" {
		t.Fatalf("expected signed negative debt -12.50 for active owner, got %q", teams[0].BalanceCNY)
	}
	if teams[1].BalanceCNY != "" || teams[1].SpendLimitCNY != "" {
		t.Fatalf("regular unlimited member leaked balance=%q spendLimit=%q", teams[1].BalanceCNY, teams[1].SpendLimitCNY)
	}
	if teams[2].BalanceCNY != "" {
		t.Fatalf("frozen admin leaked balance=%q", teams[2].BalanceCNY)
	}
	if teams[3].Status != "unknown" || teams[3].MemberStatus != "unknown" || teams[3].BalanceCNY != "" {
		t.Fatalf("missing statuses must fail closed as unknown, got %+v", teams[3])
	}
}

func TestMarkDoomedCredentialClearsActiveTeamID(t *testing.T) {
	dir := t.TempDir()
	svc, err := New(Options{DataDir: dir, Origin: "http://127.0.0.1:18080"})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer svc.Close()
	svc.mu.Lock()
	svc.state.ActiveTeamID = "team_account_a"
	svc.state.ActiveTeamName = "账号A团队"
	svc.state.TeamsSynced = true
	svc.mu.Unlock()

	svc.markDoomedCredential(StateExpired, "expired")
	if svc.state.ActiveTeamID != "" || svc.state.ActiveTeamName != "" || svc.state.TeamsSynced {
		t.Fatalf("markDoomedCredential must clear team state, got %+v", svc.state)
	}
}
