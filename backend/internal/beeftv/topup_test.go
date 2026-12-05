package beeftv

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/workspace"
)

func newConnectedTopUpTestServiceWithOpen(t *testing.T, handler http.HandlerFunc, openFn func(string) error) *Service {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	dataDir := t.TempDir()
	encrypted, err := encryptSecret(dataDir, "sk-test-desktop-token")
	if err != nil {
		t.Fatalf("encryptSecret: %v", err)
	}
	initial := persistedState{
		AuthorizationOrigin: server.URL,
		ProviderBaseURL:     server.URL,
		SchemaVersion:       connectionSchema,
		Status:              StateConnected,
		EncryptedAPIKey:     encrypted,
		Market:              "enterprise",
		Group:               "enterprise",
		Account:             &Account{ID: "42", Username: "creator", DisplayName: "测试创作者", Email: "creator@example.com"},
		KeyName:             "BeefTV - Mac",
		TokenID:             "9",
		Acked:               true,
		CatalogOK:           true,
		Balance:             BalanceUnknown,
	}
	if err := saveState(dataDir, initial); err != nil {
		t.Fatalf("saveState: %v", err)
	}
	svc, err := New(Options{
		DataDir:    dataDir,
		Origin:     server.URL,
		HTTPClient: server.Client(),
		Provider:   &workspace.ProviderConfig{},
		OpenURL:    openFn,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(svc.Close)
	return svc
}

func newConnectedTopUpTestService(t *testing.T, handler http.HandlerFunc, opened *[]string) *Service {
	t.Helper()
	return newConnectedTopUpTestServiceWithOpen(t, handler, func(target string) error {
		if opened != nil {
			*opened = append(*opened, target)
		}
		return nil
	})
}

func TestValidateCheckoutURLAllowlist(t *testing.T) {
	cases := []struct {
		name    string
		origin  string
		raw     string
		wantErr bool
	}{
		{
			name:    "same-origin topup launch allowed",
			origin:  "https://beeftv.app",
			raw:     "https://beeftv.app/api/payments/enterprise/topup-launch?trade_no=T1&exp=1&sig=abc",
			wantErr: false,
		},
		{
			name:    "loopback test preview checkout allowed",
			origin:  "http://127.0.0.1:18080",
			raw:     "http://127.0.0.1:18080/api/preview/checkout?trade_no=T1",
			wantErr: false,
		},
		{
			name:    "third-party card gateway host rejected",
			origin:  "https://beeftv.app",
			raw:     "https://checkout.external-gateway.example/cs_live_123",
			wantErr: true,
		},
		{
			name:    "scheme downgrade rejected",
			origin:  "https://beeftv.app",
			raw:     "http://beeftv.app/api/payments/enterprise/topup-launch?trade_no=T1&exp=1&sig=abc",
			wantErr: true,
		},
		{
			name:    "non-matching port rejected",
			origin:  "https://beeftv.app",
			raw:     "https://beeftv.app:8443/api/payments/enterprise/topup-launch?trade_no=T1&exp=1&sig=abc",
			wantErr: true,
		},
		{
			name:    "userinfo rejected",
			origin:  "https://beeftv.app",
			raw:     "https://user@beeftv.app/api/payments/enterprise/topup-launch?trade_no=T1",
			wantErr: true,
		},
		{
			name:    "fragment rejected",
			origin:  "https://beeftv.app",
			raw:     "https://beeftv.app/api/payments/enterprise/topup-launch?trade_no=T1#frag",
			wantErr: true,
		},
		{
			name:    "arbitrary same-origin path rejected",
			origin:  "https://beeftv.app",
			raw:     "https://beeftv.app/evil-redirect",
			wantErr: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ValidateCheckoutURL(tc.origin, tc.raw)
			if tc.wantErr && err == nil {
				t.Fatalf("expected error for %q, got nil", tc.raw)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("expected %q to pass, got %v", tc.raw, err)
			}
		})
	}
}

func TestTopUpLifecycleUpdatesConnectionBalance(t *testing.T) {
	var opened []string
	var reconcileCount atomic.Int32
	var svc *Service
	svc = newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer sk-test-desktop-token" {
			t.Errorf("unexpected Authorization header: %q", got)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/beeftv/connection":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"market":      "enterprise",
				"account":     map[string]any{"id": 42, "display_name": "测试创作者", "email": "creator@example.com"},
				"token_id":    9,
				"key_name":    "BeefTV - Mac",
				"balance_cny": "28.50",
				"quota":       14250000,
			})
		case "/v1/beeftv/topup/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"currency":            "CNY",
					"enable_online_topup": true,
					"pay_methods": []map[string]string{
						{"type": "wxpay", "name": "微信支付"},
						{"type": "alipay", "name": "支付宝"},
						{"type": "custom1", "name": "内部渠道"},
					},
					"min_topup":         20,
					"max_topup":         100000,
					"amount_options":    []int{50, 100, 200, 500},
					"enable_card_topup": true,
					"card": map[string]any{
						"payment_currency": "USD",
						"credit_currency":  "CNY",
						"min_amount":       5,
						"max_amount":       10000,
						"usd_cny_rate":     "7.12",
					},
					"balance_cny": "28.50",
					"quota":       14250000,
				},
			})
		case "/v1/beeftv/topup/checkout":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			method, _ := body["payment_method"].(string)
			tradeNo := "T100"
			amount := map[string]string{"currency": "CNY", "value": "100.00"}
			credit := map[string]string{"currency": "CNY", "value": "100.00"}
			fxRate := ""
			if method == "card" {
				tradeNo = "TCARD200"
				amount = map[string]string{"currency": "USD", "value": "10.00"}
				credit = map[string]string{"currency": "CNY", "value": "71.20"}
				fxRate = "7.12"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"checkout_url":   svc.Origin() + "/api/payments/enterprise/topup-launch?trade_no=" + tradeNo + "&exp=999&sig=ok",
					"trade_no":       tradeNo,
					"payment_method": method,
					"fx_rate":        fxRate,
					"amount":         amount,
					"credit":         credit,
				},
			})
		case "/v1/beeftv/topup/reconcile":
			call := reconcileCount.Add(1)
			credited := call == 1
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"status":      "success",
					"credited":    credited,
					"settled":     true,
					"balance_cny": "128.50",
					"quota":       64250000,
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}, &opened)

	summary, err := svc.RefreshBalance(context.Background())
	if err != nil {
		t.Fatalf("RefreshBalance: %v", err)
	}
	if summary.Balance != BalanceAvailable || summary.BalanceCNY != "28.50" {
		t.Fatalf("unexpected refreshed balance: %+v", summary)
	}

	info, err := svc.TopUpInfo(context.Background())
	if err != nil {
		t.Fatalf("TopUpInfo: %v", err)
	}
	if !info.EnableOnlineTopUp || !info.EnableCardTopUp || len(info.PayMethods) != 2 || info.Card == nil || info.Card.USDCNYRate != "7.12" {
		t.Fatalf("unexpected TopUpInfo: %+v", info)
	}

	checkout, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "wxpay", Amount: 100})
	if err != nil {
		t.Fatalf("StartTopUpCheckout wxpay: %v", err)
	}
	if !checkout.Opened || checkout.TradeNo != "T100" || len(opened) != 1 || !strings.Contains(opened[0], "/api/payments/enterprise/topup-launch?trade_no=T100") {
		t.Fatalf("unexpected wxpay checkout result=%+v opened=%v", checkout, opened)
	}

	cardCheckout, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "card", AmountUSD: "10.00"})
	if err != nil {
		t.Fatalf("StartTopUpCheckout card: %v", err)
	}
	if !cardCheckout.Opened || cardCheckout.TradeNo != "TCARD200" || cardCheckout.FXRate != "7.12" || len(opened) != 2 || !strings.Contains(opened[1], "/api/payments/enterprise/topup-launch?trade_no=TCARD200") {
		t.Fatalf("unexpected card checkout result=%+v opened=%v", cardCheckout, opened)
	}

	reconcile1, err := svc.ReconcileTopUp(context.Background(), "T100")
	if err != nil {
		t.Fatalf("ReconcileTopUp #1: %v", err)
	}
	if reconcile1.Status != "success" || !reconcile1.Credited || !reconcile1.Settled || reconcile1.Connection.BalanceCNY != "128.50" {
		t.Fatalf("unexpected first reconcile result: %+v", reconcile1)
	}

	// Second reconcile simulates webhook-already-settled idempotent response (credited=false, settled=true).
	reconcile2, err := svc.ReconcileTopUp(context.Background(), "T100")
	if err != nil {
		t.Fatalf("ReconcileTopUp #2: %v", err)
	}
	if reconcile2.Status != "success" || reconcile2.Credited || !reconcile2.Settled || reconcile2.Connection.BalanceCNY != "128.50" {
		t.Fatalf("unexpected idempotent reconcile result: %+v", reconcile2)
	}
}

func TestStartTopUpCheckoutPreservesOrderOnOpenOrURLFailure(t *testing.T) {
	var returnUntrustedURL atomic.Bool
	var svc *Service
	svc = newConnectedTopUpTestServiceWithOpen(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		checkoutURL := svc.Origin() + "/api/payments/enterprise/topup-launch?trade_no=T-OPEN-ERR&exp=999&sig=ok"
		if returnUntrustedURL.Load() {
			checkoutURL = "https://untrusted.example/pay"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"success": true,
			"data": map[string]any{
				"checkout_url":   checkoutURL,
				"trade_no":       "T-OPEN-ERR",
				"payment_method": "alipay",
				"amount":         map[string]string{"currency": "CNY", "value": "50.00"},
				"credit":         map[string]string{"currency": "CNY", "value": "50.00"},
			},
		})
	}, func(string) error {
		return errors.New("launcher unavailable")
	})

	resOpenFail, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "alipay", Amount: 50})
	if err != nil {
		t.Fatalf("expected order summary to be preserved when openURL fails, got err=%v", err)
	}
	if resOpenFail.TradeNo != "T-OPEN-ERR" || resOpenFail.Opened || resOpenFail.OpenError == "" {
		t.Fatalf("expected Opened=false with preserved TradeNo and OpenError, got %+v", resOpenFail)
	}

	returnUntrustedURL.Store(true)
	resURLFail, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "alipay", Amount: 50})
	if err != nil {
		t.Fatalf("expected order summary to be preserved when checkout_url fails validation, got err=%v", err)
	}
	if resURLFail.TradeNo != "T-OPEN-ERR" || resURLFail.Opened || resURLFail.OpenError == "" {
		t.Fatalf("expected Opened=false with preserved TradeNo on untrusted URL, got %+v", resURLFail)
	}
}

func TestReconcileBalanceNotOverwrittenByStaleRefresh(t *testing.T) {
	refreshEntered := make(chan struct{})
	releaseRefresh := make(chan struct{})
	svc := newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/beeftv/connection":
			close(refreshEntered)
			<-releaseRefresh
			_ = json.NewEncoder(w).Encode(map[string]any{
				"market":      "enterprise",
				"account":     map[string]any{"id": 42, "display_name": "测试创作者"},
				"balance_cny": "10.00",
				"quota":       5000000,
			})
		case "/v1/beeftv/topup/reconcile":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"status":      "success",
					"credited":    true,
					"settled":     true,
					"balance_cny": "110.00",
					"quota":       55000000,
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}, nil)

	refreshDone := make(chan error, 1)
	go func() {
		_, err := svc.RefreshBalance(context.Background())
		refreshDone <- err
	}()

	<-refreshEntered
	reconciled, err := svc.ReconcileTopUp(context.Background(), "T-RACE-1")
	if err != nil {
		t.Fatalf("ReconcileTopUp: %v", err)
	}
	if reconciled.BalanceCNY != "110.00" {
		t.Fatalf("expected reconciled balance 110.00, got %+v", reconciled)
	}

	close(releaseRefresh)
	if err := <-refreshDone; err != nil {
		t.Fatalf("RefreshBalance: %v", err)
	}
	if got := svc.Status().BalanceCNY; got != "110.00" {
		t.Fatalf("stale RefreshBalance overwrote authoritative reconciled balance: got %q, want 110.00", got)
	}
}

func TestTopUpUpstreamErrorMapping(t *testing.T) {
	var upstreamStatus atomic.Int32
	var upstreamBody atomic.Value
	upstreamBody.Store(`{"message":"网关暂不可用"}`)

	svc := newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(int(upstreamStatus.Load()))
		_, _ = w.Write([]byte(upstreamBody.Load().(string)))
	}, nil)

	for _, tc := range []struct {
		status     int
		body       string
		wantStatus int
		wantReason kernel.ErrorReason
	}{
		{http.StatusTooManyRequests, `{"message":"请求过于频繁"}`, http.StatusTooManyRequests, kernel.ReasonRateLimited},
		{http.StatusBadGateway, `{"message":"上游收银台不可用"}`, http.StatusBadGateway, kernel.ReasonBadGateway},
		{http.StatusServiceUnavailable, `{"message":"充值维护中"}`, http.StatusServiceUnavailable, kernel.ReasonUnavailable},
		{http.StatusOK, `{"success":false,"error":{"code":"desktop_token_required","message":"forbidden"}}`, http.StatusUnauthorized, kernel.ReasonUnauthorized},
	} {
		upstreamStatus.Store(int32(tc.status))
		upstreamBody.Store(tc.body)
		_, err := svc.TopUpInfo(context.Background())
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) {
			t.Fatalf("status=%d expected *kernel.AppError, got %T (%v)", tc.status, err, err)
		}
		if appErr.Status != tc.wantStatus || appErr.Reason != tc.wantReason {
			t.Fatalf("status=%d got AppError{Status:%d, Reason:%q}, want Status:%d Reason:%q", tc.status, appErr.Status, appErr.Reason, tc.wantStatus, tc.wantReason)
		}
	}
	if got := svc.Status().State; got != StateRevoked {
		t.Fatalf("expected desktop_token_required to mark connection revoked, got %q", got)
	}
}

func TestTopUpInlineWeChatQRSkipsBrowserAndStatusPollUpdatesBalance(t *testing.T) {
	var opened []string
	var qrURL atomic.Value
	qrURL.Store("weixin://wxpay/bizpayurl?pr=inline123")
	var statusMode atomic.Value
	statusMode.Store("pending")

	var svc *Service
	svc = newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/beeftv/topup/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"currency":            "CNY",
					"enable_online_topup": true,
					"pay_methods": []map[string]string{
						{"type": "wxpay", "name": "微信支付", "min_topup": "20", "inline_qr": "true"},
						{"type": "alipay", "name": "支付宝"},
					},
					"min_topup": 20,
					"max_topup": 100000,
				},
			})
		case "/v1/beeftv/topup/checkout":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			method, _ := body["payment_method"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"checkout_url":   svc.Origin() + "/api/payments/enterprise/topup-launch?trade_no=WXT1234567890ABCD&exp=999&sig=ok",
					"trade_no":       "WXT1234567890ABCD",
					"payment_method": method,
					"qr_code_url":    qrURL.Load().(string),
					"qr_expires_at":  "2026-12-03T19:30:00+08:00",
					"amount":         map[string]string{"currency": "CNY", "value": "100.00"},
					"credit":         map[string]string{"currency": "CNY", "value": "100.00"},
				},
			})
		case "/v1/beeftv/topup/status":
			if r.URL.Query().Get("trade_no") != "WXT1234567890ABCD" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			st := statusMode.Load().(string)
			settled := st == "success"
			balance := "28.50"
			quota := int64(14250000)
			if settled {
				balance = "128.50"
				quota = 64250000
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"trade_no":    "WXT1234567890ABCD",
					"status":      st,
					"settled":     settled,
					"balance_cny": balance,
					"quota":       quota,
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}, &opened)

	info, err := svc.TopUpInfo(context.Background())
	if err != nil {
		t.Fatalf("TopUpInfo: %v", err)
	}
	if len(info.PayMethods) != 2 || !info.PayMethods[0].InlineQR || info.PayMethods[1].InlineQR {
		t.Fatalf("expected wxpay inlineQr=true and alipay inlineQr=false, got %+v", info.PayMethods)
	}

	// Valid weixin://wxpay/ QR skips openURL and returns inline QR metadata.
	res, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "wxpay", Amount: 100})
	if err != nil {
		t.Fatalf("StartTopUpCheckout inline wxpay: %v", err)
	}
	if !res.Opened || res.QRCodeURL != "weixin://wxpay/bizpayurl?pr=inline123" || res.QRExpiresAt != "2026-12-03T19:30:00+08:00" {
		t.Fatalf("unexpected inline wxpay checkout result: %+v", res)
	}
	if len(opened) != 0 {
		t.Fatalf("expected inline wxpay QR not to open system browser, got opened=%v", opened)
	}

	// Non-weixin scheme or bare prefix is rejected from inline rendering and falls back to validated browser launch.
	for _, badQR := range []string{"https://evil.example/phish", "weixin://wxpay/"} {
		qrURL.Store(badQR)
		fallbackRes, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "wxpay", Amount: 100})
		if err != nil {
			t.Fatalf("StartTopUpCheckout invalid qr fallback (%q): %v", badQR, err)
		}
		if fallbackRes.QRCodeURL != "" || !fallbackRes.Opened {
			t.Fatalf("expected invalid qr_code_url %q to fall back to browser launch, got res=%+v", badQR, fallbackRes)
		}
	}
	if len(opened) != 2 {
		t.Fatalf("expected 2 fallback browser opens, got opened=%v", opened)
	}

	// Read-only status polling reports pending then settled with authoritative balance update.
	pendingStatus, err := svc.GetTopUpStatus(context.Background(), "WXT1234567890ABCD")
	if err != nil {
		t.Fatalf("GetTopUpStatus pending: %v", err)
	}
	if pendingStatus.Status != "pending" || pendingStatus.Settled || pendingStatus.BalanceCNY != "" {
		t.Fatalf("unexpected pending status: %+v", pendingStatus)
	}

	statusMode.Store("success")
	settledStatus, err := svc.GetTopUpStatus(context.Background(), "WXT1234567890ABCD")
	if err != nil {
		t.Fatalf("GetTopUpStatus settled: %v", err)
	}
	if settledStatus.Status != "success" || !settledStatus.Settled || settledStatus.BalanceCNY != "128.50" || settledStatus.Connection.BalanceCNY != "128.50" {
		t.Fatalf("unexpected settled status: %+v", settledStatus)
	}
}

func TestTopUpStatusRejectsEmptyPayloadAndDoesNotOverwriteNewerReconcile(t *testing.T) {
	statusStarted := make(chan struct{})
	releaseStatus := make(chan struct{})
	var mode atomic.Value
	mode.Store("empty")

	svc := newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/beeftv/topup/status":
			switch mode.Load().(string) {
			case "empty":
				_, _ = w.Write([]byte(`{"success":true,"data":{}}`))
			case "paid_unsettled":
				_, _ = w.Write([]byte(`{"success":true,"data":{"trade_no":"WXT1","status":"success","settled":false,"balance_cny":"999.00"}}`))
			case "stale_settled":
				close(statusStarted)
				<-releaseStatus
				_, _ = w.Write([]byte(`{"success":true,"data":{"trade_no":"WXT1","status":"success","settled":true,"balance_cny":"128.50"}}`))
			}
		case "/v1/beeftv/topup/reconcile":
			_, _ = w.Write([]byte(`{"success":true,"data":{"status":"success","credited":true,"settled":true,"balance_cny":"228.50"}}`))
		default:
			http.NotFound(w, r)
		}
	}, nil)

	// Empty 200 payload must fail with topup_status_invalid instead of silently returning no-op.
	if _, err := svc.GetTopUpStatus(context.Background(), "WXT1"); err == nil {
		t.Fatal("expected error for empty status payload")
	} else if appErr, ok := err.(*kernel.AppError); !ok || appErr.Reason != "topup_status_invalid" {
		t.Fatalf("expected topup_status_invalid, got %T %v", err, err)
	}

	// Paid but unsettled status must not apply balance yet.
	mode.Store("paid_unsettled")
	unsettled, err := svc.GetTopUpStatus(context.Background(), "WXT1")
	if err != nil {
		t.Fatalf("GetTopUpStatus paid_unsettled: %v", err)
	}
	if unsettled.Settled || unsettled.BalanceCNY != "" {
		t.Fatalf("unsettled status must not overwrite balance: %+v", unsettled)
	}

	// Stale settled status that started before a newer reconcile must not overwrite reconciled balance.
	mode.Store("stale_settled")
	done := make(chan TopUpStatusResult, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := svc.GetTopUpStatus(context.Background(), "WXT1")
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()
	<-statusStarted
	reconciled, err := svc.ReconcileTopUp(context.Background(), "WXT1")
	if err != nil {
		t.Fatalf("ReconcileTopUp: %v", err)
	}
	if reconciled.BalanceCNY != "228.50" {
		t.Fatalf("expected reconciled balance 228.50, got %+v", reconciled)
	}
	close(releaseStatus)
	select {
	case err := <-errCh:
		t.Fatalf("GetTopUpStatus stale_settled: %v", err)
	case stale := <-done:
		if stale.BalanceCNY != "228.50" || svc.Status().BalanceCNY != "228.50" {
			t.Fatalf("stale settled status overwrote newer reconcile balance: res=%+v state=%+v", stale, svc.Status())
		}
	}

	// Reject U+FEFF inside WeChat QR URL to match JS \s validation.
	if _, ok := validateWeChatQRCodeURL("weixin://wxpay/bizpayurl?pr=abc\uFEFF123"); ok {
		t.Fatal("validateWeChatQRCodeURL accepted U+FEFF")
	}
}

func TestTopUpStatusSettledRefreshesAuthoritativeBalanceWhenSkippedOrMissing(t *testing.T) {
	var refreshCalls atomic.Int32
	svc := newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/beeftv/topup/status":
			_, _ = w.Write([]byte(`{"success":true,"data":{"trade_no":"WXT2","status":"success","settled":true}}`))
		case "/v1/beeftv/connection":
			refreshCalls.Add(1)
			_, _ = w.Write([]byte(`{"account":{"id":"u1"},"balance":"available","balance_cny":"388.00"}`))
		default:
			http.NotFound(w, r)
		}
	}, nil)

	res, err := svc.GetTopUpStatus(context.Background(), "WXT2")
	if err != nil {
		t.Fatalf("GetTopUpStatus missing balance: %v", err)
	}
	if !res.Settled || res.BalanceCNY != "388.00" || res.Connection.BalanceCNY != "388.00" || refreshCalls.Load() != 1 {
		t.Fatalf("expected settled status without balance to refresh authoritative balance, got res=%+v refreshCalls=%d", res, refreshCalls.Load())
	}
}

func TestAlipayInlineQREmbedAndInAppCheckoutWindow(t *testing.T) {
	var openedBrowser []string
	var openedWindow []string
	var openedWindowTitles []string
	var lastFailureFnMu sync.Mutex
	var lastFailureFn func(string)
	var closeCalls atomic.Int32
	var windowFail atomic.Bool
	var alipayActionURL atomic.Value
	alipayActionURL.Store("https://openapi.alipay.com/gateway.do?charset=utf-8")
	var alipayBizContent atomic.Value
	alipayBizContent.Store(`{"out_trade_no":"ALT1234567890ABCD","qr_pay_mode":"4","qrcode_width":"184"}`)
	var statusPending atomic.Bool
	var malformedEmbed atomic.Bool

	var svc *Service
	svc = newConnectedTopUpTestServiceWithOpen(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/beeftv/topup/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"currency":            "CNY",
					"enable_online_topup": true,
					"pay_methods": []map[string]string{
						{"type": "wxpay", "name": "微信支付", "inline_qr": "true"},
						{"type": "alipay", "name": "支付宝", "inline_qr": "true"},
					},
					"min_topup":         20,
					"max_topup":         100000,
					"amount_options":    []int{50, 100},
					"enable_card_topup": true,
					"card": map[string]any{
						"payment_currency": "USD",
						"credit_currency":  "CNY",
						"min_amount":       5,
						"max_amount":       10000,
						"usd_cny_rate":     "7.20",
					},
				},
			})
		case "/v1/beeftv/topup/checkout":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			method, _ := body["payment_method"].(string)
			if method == "alipay" {
				embedPayload := any(map[string]any{
					"action_url": alipayActionURL.Load().(string),
					"fields": map[string]string{
						"app_id":      "2021007129684094",
						"method":      "alipay.trade.page.pay",
						"sign_type":   "RSA2",
						"biz_content": alipayBizContent.Load().(string),
						"sign":        "mock-rsa2-sig",
					},
				})
				if malformedEmbed.Load() {
					embedPayload = map[string]any{
						"action_url": "https://openapi.alipay.com/gateway.do?charset=utf-8",
						"fields":     map[string]any{"app_id": 123456},
					}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": true,
					"data": map[string]any{
						"checkout_url":   svc.Origin() + "/api/payments/enterprise/topup-launch?trade_no=ALT1234567890ABCD&exp=999&sig=ok",
						"trade_no":       "ALT1234567890ABCD",
						"payment_method": "alipay",
						"qr_expires_at":  "2026-12-05T16:00:00+08:00",
						"qr_embed":       embedPayload,
						"amount":         map[string]string{"currency": "CNY", "value": "100.00"},
						"credit":         map[string]string{"currency": "CNY", "value": "100.00"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"checkout_url":   svc.Origin() + "/api/payments/enterprise/topup-launch?trade_no=CARD1234567890&exp=999&sig=ok",
					"trade_no":       "CARD1234567890",
					"payment_method": "card",
					"amount":         map[string]string{"currency": "USD", "value": "10.00"},
					"credit":         map[string]string{"currency": "CNY", "value": "72.00"},
				},
			})
		case "/v1/beeftv/topup/status":
			tradeNo := r.URL.Query().Get("trade_no")
			if statusPending.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": true,
					"data": map[string]any{
						"trade_no": tradeNo,
						"status":   "pending",
						"settled":  false,
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"trade_no":    tradeNo,
					"status":      "success",
					"settled":     true,
					"balance_cny": "172.00",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}, func(raw string) error {
		openedBrowser = append(openedBrowser, raw)
		return nil
	})
	svc.openCheckoutWindow = func(targetURL, title, _ string, onFailure func(string)) error {
		if windowFail.Load() {
			return errors.New("window unavailable")
		}
		openedWindow = append(openedWindow, targetURL)
		openedWindowTitles = append(openedWindowTitles, title)
		lastFailureFnMu.Lock()
		lastFailureFn = onFailure
		lastFailureFnMu.Unlock()
		return nil
	}
	svc.closeCheckoutWindow = func() {
		closeCalls.Add(1)
	}

	// 0. TopUpInfo advertises inAppWindowSupported=true when hook is present.
	info, err := svc.TopUpInfo(context.Background())
	if err != nil || !info.InAppWindowSupported {
		t.Fatalf("expected InAppWindowSupported=true, got info=%+v err=%v", info, err)
	}

	// 1. Valid Alipay qr_embed returns inline_qr without opening window or browser.
	alipayRes, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "alipay", Amount: 100})
	if err != nil {
		t.Fatalf("StartTopUpCheckout inline alipay: %v", err)
	}
	if !alipayRes.Opened || alipayRes.CheckoutMode != TopUpCheckoutModeInlineQR || alipayRes.QREmbed == nil || alipayRes.QREmbed.ActionURL != "https://openapi.alipay.com/gateway.do?charset=utf-8" {
		t.Fatalf("unexpected inline alipay result: %+v", alipayRes)
	}
	if len(openedWindow) != 0 || len(openedBrowser) != 0 {
		t.Fatalf("expected inline alipay not to open window/browser, got window=%v browser=%v", openedWindow, openedBrowser)
	}

	// 2. Non-QR biz_content (mode 2, absent, invalid JSON), bad port, and malformed qr_embed fall back safely.
	for _, tc := range []struct {
		name      string
		actionURL string
		biz       string
		malformed bool
	}{
		{"wrong_host", "https://evil.example.com/gateway.do?charset=utf-8", `{"qr_pay_mode":"4","qrcode_width":"184"}`, false},
		{"non_443_port", "https://openapi.alipay.com:8443/gateway.do?charset=utf-8", `{"qr_pay_mode":"4","qrcode_width":"184"}`, false},
		{"mode_2", "https://openapi.alipay.com/gateway.do?charset=utf-8", `{"qr_pay_mode":"2","qrcode_width":"184"}`, false},
		{"mode_absent", "https://openapi.alipay.com/gateway.do?charset=utf-8", `{"out_trade_no":"ALT1"}`, false},
		{"invalid_json", "https://openapi.alipay.com/gateway.do?charset=utf-8", `{not-json`, false},
		{"malformed_embed", "https://openapi.alipay.com/gateway.do?charset=utf-8", `{"qr_pay_mode":"4","qrcode_width":"184"}`, true},
	} {
		alipayActionURL.Store(tc.actionURL)
		alipayBizContent.Store(tc.biz)
		malformedEmbed.Store(tc.malformed)
		res, startErr := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "alipay", Amount: 100})
		if startErr != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, startErr)
		}
		if res.QREmbed != nil || res.CheckoutMode != TopUpCheckoutModeInAppWindow || !res.Opened {
			t.Fatalf("%s: expected fallback to in_app_window, got %+v", tc.name, res)
		}
	}
	malformedEmbed.Store(false)
	alipayActionURL.Store("https://openapi.alipay.com/gateway.do?charset=utf-8")
	alipayBizContent.Store(`{"out_trade_no":"ALT1234567890ABCD","qr_pay_mode":"4","qrcode_width":"184"}`)

	// Production origin rejects local preview qr_embed; matching enterprise.localhost preview accepts it.
	validFields := map[string]string{
		"app_id":      "2021007129684094",
		"method":      "alipay.trade.page.pay",
		"sign_type":   "RSA2",
		"biz_content": `{"qr_pay_mode":"4","qrcode_width":"184"}`,
		"sign":        "sig",
	}
	if _, ok := validateAlipayQREmbedForm(ProductionOrigin, "http://127.0.0.1:8080/api/preview/checkout", validFields); ok {
		t.Fatal("production origin must reject local preview qr_embed")
	}
	if _, ok := validateAlipayQREmbedForm("http://enterprise.localhost:3000", "http://enterprise.localhost:3000/api/preview/checkout", validFields); !ok {
		t.Fatal("matching enterprise.localhost preview origin must accept preview qr_embed")
	}

	// 3. Card checkout opens native in-app checkout window; close is strictly trade-scoped.
	prevWindowCount := len(openedWindow)
	cardRes, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "card", AmountUSD: "10.00"})
	if err != nil {
		t.Fatalf("StartTopUpCheckout card in-app: %v", err)
	}
	if !cardRes.Opened || cardRes.CheckoutMode != TopUpCheckoutModeInAppWindow || len(openedWindow) != prevWindowCount+1 || openedWindowTitles[len(openedWindowTitles)-1] != "国际银行卡支付" || len(openedBrowser) != 0 {
		t.Fatalf("expected card checkout in-app window, got res=%+v window=%v browser=%v", cardRes, openedWindow, openedBrowser)
	}

	// Closing a different trade must NOT close the active CARD window.
	beforeClose := closeCalls.Load()
	if svc.CloseCheckoutWindow("OTHER_TRADE_NO") {
		t.Fatal("expected CloseCheckoutWindow for unrelated trade to be ignored")
	}
	if closeCalls.Load() != beforeClose {
		t.Fatalf("expected closeCalls unchanged, got %d vs %d", closeCalls.Load(), beforeClose)
	}

	// Runtime native window load failure surfaces windowError on pending GetTopUpStatus.
	statusPending.Store(true)
	lastFailureFnMu.Lock()
	failFn := lastFailureFn
	lastFailureFnMu.Unlock()
	if failFn == nil {
		t.Fatal("expected onFailure callback to be supplied")
	}
	failFn("应用内支付窗口加载失败，请点击「在系统浏览器中打开」完成付款。")
	pendingStatus, err := svc.GetTopUpStatus(context.Background(), "CARD1234567890")
	if err != nil || !strings.Contains(pendingStatus.WindowError, "在系统浏览器中打开") {
		t.Fatalf("expected pending status to surface windowError, got %+v err=%v", pendingStatus, err)
	}

	// ForceBrowser bypasses in-app window and clears previous windowError.
	forcedBrowserRes, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "card", TradeNo: "CARD1234567890", ForceBrowser: true})
	if err != nil || !forcedBrowserRes.Opened || forcedBrowserRes.CheckoutMode != TopUpCheckoutModeBrowser || len(openedBrowser) != 1 {
		t.Fatalf("expected forceBrowser to open system browser, got res=%+v browser=%v err=%v", forcedBrowserRes, openedBrowser, err)
	}
	clearedStatus, err := svc.GetTopUpStatus(context.Background(), "CARD1234567890")
	if err != nil || clearedStatus.WindowError != "" {
		t.Fatalf("expected windowError cleared after forceBrowser, got %+v err=%v", clearedStatus, err)
	}

	// 4. Re-open in-app window, then settled status closes the matching window.
	statusPending.Store(false)
	_, err = svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "card", TradeNo: "CARD1234567890"})
	if err != nil {
		t.Fatalf("reopen card in-app: %v", err)
	}
	beforeSettleClose := closeCalls.Load()
	settledRes, err := svc.GetTopUpStatus(context.Background(), "CARD1234567890")
	if err != nil || !settledRes.Settled {
		t.Fatalf("GetTopUpStatus card settled: res=%+v err=%v", settledRes, err)
	}
	if closeCalls.Load() != beforeSettleClose+1 {
		t.Fatalf("expected settled status to close matching checkout window, got closeCalls=%d", closeCalls.Load())
	}

	// 5. When native in-app window fails to open, card checkout gracefully falls back to system browser.
	windowFail.Store(true)
	browserRes, err := svc.StartTopUpCheckout(context.Background(), TopUpCheckoutInput{PaymentMethod: "card", AmountUSD: "10.00"})
	if err != nil {
		t.Fatalf("StartTopUpCheckout card browser fallback: %v", err)
	}
	if !browserRes.Opened || browserRes.CheckoutMode != TopUpCheckoutModeBrowser || len(openedBrowser) != 2 {
		t.Fatalf("expected graceful browser fallback, got res=%+v browser=%v", browserRes, openedBrowser)
	}
}
