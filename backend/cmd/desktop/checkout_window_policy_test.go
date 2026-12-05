package main

import "testing"

func TestCheckoutNavigationURLPolicy(t *testing.T) {
	prodOrigin := "https://beeftv.cn"
	allowedProd := []string{
		"about:blank",
		"https://beeftv.cn/api/payments/enterprise/topup-launch?trade_no=1&exp=2&sig=abc",
		"https://checkout.anyway.sh/b/abc",
		"https://checkout.stripe.com/c/pay/cs_live_123",
		"https://openapi.alipay.com/gateway.do?charset=utf-8",
	}
	for _, raw := range allowedProd {
		if !isAllowedCheckoutNavigationURL(raw, prodOrigin) {
			t.Fatalf("expected production navigation URL %q to be allowed", raw)
		}
	}

	blockedProd := []string{
		"",
		"   ",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,<h1>hi</h1>",
		"beeftv://skill/install",
		"http://example.com/phish",
		"http://127.0.0.1:8080/api/preview/checkout",
		"http://localhost:3000/api/preview/checkout",
		"http://enterprise.localhost:3000/api/preview/checkout",
		"https://user:pass@checkout.anyway.sh/pay",
	}
	for _, raw := range blockedProd {
		if isAllowedCheckoutNavigationURL(raw, prodOrigin) {
			t.Fatalf("expected production navigation URL %q to be blocked", raw)
		}
	}

	// Local preview origin allows matching HTTP origin (including enterprise.localhost),
	// while still blocking arbitrary localhost ports.
	previewOrigin := "http://enterprise.localhost:3000"
	if !isAllowedCheckoutNavigationURL("http://enterprise.localhost:3000/api/preview/checkout?trade_no=1", previewOrigin) {
		t.Fatal("expected matching enterprise.localhost preview URL to be allowed")
	}
	if isAllowedCheckoutNavigationURL("http://enterprise.localhost:4000/api/preview/checkout", previewOrigin) {
		t.Fatal("expected different port on enterprise.localhost to be blocked")
	}
	if isAllowedCheckoutNavigationURL("http://127.0.0.1:8080/other", previewOrigin) {
		t.Fatal("expected unrelated loopback host to be blocked")
	}

	// Popup policy rejects empty strings and about:blank so popups never wipe the checkout view.
	for _, raw := range []string{"", "about:blank", "javascript:alert(1)"} {
		if isAllowedCheckoutPopupURL(raw, prodOrigin) {
			t.Fatalf("expected popup URL %q to be rejected", raw)
		}
	}
	if !isAllowedCheckoutPopupURL("https://3ds.bank.example/challenge", prodOrigin) {
		t.Fatal("expected HTTPS 3DS popup URL to be allowed")
	}
}

func TestCheckoutReturnURLMatcher(t *testing.T) {
	cnOrigin := "https://beeftv.cn"
	appOrigin := "https://beeftv.app"
	for _, tc := range []struct {
		raw    string
		origin string
		want   bool
	}{
		{"https://beeftv.cn/console/topup?payment=success&order_id=ORD1", cnOrigin, true},
		{"https://beeftv.cn/console/topup/", cnOrigin, true},
		// Card checkout may return to legacy beeftv.app while desktop connected to beeftv.cn, and vice versa.
		{"https://beeftv.app/console/topup?payment=success&order_id=ORD1", cnOrigin, true},
		{"https://beeftv.app:443/console/topup?payment=cancelled", cnOrigin, true},
		{"https://beeftv.cn/console/topup?payment=success", appOrigin, true},
		{"https://beeftv.app/console/topup?payment=cancelled", appOrigin, true},
		{"http://beeftv.app/console/topup", cnOrigin, false},
		{"https://beeftv.app:8443/console/topup", cnOrigin, false},
		{"https://beeftv.cn/api/payments/enterprise/topup-launch?trade_no=1", cnOrigin, false},
		{"https://evil.beeftv.cn/console/topup", cnOrigin, false},
		{"https://checkout.anyway.sh/console/topup", cnOrigin, false},
		{"http://enterprise.localhost:3000/console/topup?payment=success", "http://enterprise.localhost:3000", true},
		{"http://enterprise.localhost:4000/console/topup?payment=success", "http://enterprise.localhost:3000", false},
	} {
		if got := isCheckoutReturnURL(tc.raw, tc.origin); got != tc.want {
			t.Fatalf("isCheckoutReturnURL(%q, %q) = %v, want %v", tc.raw, tc.origin, got, tc.want)
		}
	}
}
