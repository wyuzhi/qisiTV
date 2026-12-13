package beeftv

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestMembershipInfoCheckoutStatusAndReconcile(t *testing.T) {
	var settled bool
	svc := newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer sk-test-desktop-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/beeftv/membership":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"plans": []map[string]any{
						{"code": "pro", "name": "Pro 个人版", "scope": "personal", "monthly_price_fen": 2900, "yearly_price_fen": 29900, "storage_limit_bytes": 53687091200, "monthly_download_bytes": 107374182400, "version_history_days": 30, "included_seats": 1, "max_seats": 1},
					},
					"personal_membership": map[string]any{"plan_code": "free", "plan_name": "Free 免费版", "status": "active"},
					"teams":               []any{},
					"payment_methods": []map[string]any{
						{"type": "wechat_native", "name": "微信支付"},
						{"type": "alipay_direct", "name": "支付宝"},
					},
					"membership_orders": []any{},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/beeftv/membership/orders/checkout":
			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req["payment_method"] == "alipay_direct" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"success": true,
					"data": map[string]any{
						"trade_no":       "ALMDESKTOP00000001",
						"payment_method": "alipay_direct",
						"amount_fen":     2900,
						"amount_cny":     "29.00",
						"description":    "BeefTV Pro 个人版（按月）",
						"expires_at":     "2026-12-13T17:00:00+08:00",
						"qr_embed": map[string]any{
							"action_url": "https://openapi.alipay.com/gateway.do?charset=utf-8",
							"fields": map[string]string{
								"app_id":      "2021007129684094",
								"method":      "alipay.trade.page.pay",
								"sign_type":   "RSA2",
								"sign":        "valid-sign",
								"biz_content": `{"out_trade_no":"ALMDESKTOP00000001","qr_pay_mode":"4","qrcode_width":192}`,
							},
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"trade_no":       "WXMDESKTOP00000001",
					"payment_method": "wechat_native",
					"amount_fen":     2900,
					"amount_cny":     "29.00",
					"description":    "BeefTV Pro 个人版（按月）",
					"code_url":       "weixin://wxpay/bizpayurl?pr=dtmem123",
					"expires_at":     "2026-12-13T17:00:00+08:00",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/beeftv/membership/orders/status":
			tradeNo := r.URL.Query().Get("trade_no")
			st := "pending"
			if settled {
				st = "success"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"trade_no": tradeNo,
					"status":   st,
					"settled":  settled,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/beeftv/membership/orders/reconcile":
			settled = true
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"status":  "success",
					"settled": true,
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}, nil)

	info, err := svc.MembershipInfo(context.Background())
	if err != nil {
		t.Fatalf("MembershipInfo: %v", err)
	}
	if len(info.Plans) != 1 || len(info.PaymentMethods) != 2 {
		t.Fatalf("unexpected overview: %+v", info)
	}

	wxRes, err := svc.StartMembershipCheckout(context.Background(), MembershipCheckoutInput{
		Action:        "subscribe",
		PlanCode:      "pro",
		BillingCycle:  "monthly",
		PaymentMethod: "wechat_native",
	})
	if err != nil {
		t.Fatalf("StartMembershipCheckout wechat: %v", err)
	}
	if wxRes.TradeNo != "WXMDESKTOP00000001" || !strings.HasPrefix(wxRes.QRCodeURL, "weixin://wxpay/") {
		t.Fatalf("unexpected wechat checkout result: %+v", wxRes)
	}

	aliRes, err := svc.StartMembershipCheckout(context.Background(), MembershipCheckoutInput{
		Action:        "subscribe",
		PlanCode:      "pro",
		BillingCycle:  "monthly",
		PaymentMethod: "alipay_direct",
	})
	if err != nil {
		t.Fatalf("StartMembershipCheckout alipay: %v", err)
	}
	if aliRes.QREmbed == nil || aliRes.QREmbed.Width != 192 {
		t.Fatalf("expected validated alipay qr_embed width=192, got %+v", aliRes.QREmbed)
	}

	st1, err := svc.GetMembershipOrderStatus(context.Background(), wxRes.TradeNo)
	if err != nil || st1.Settled || st1.Status != "pending" {
		t.Fatalf("unexpected status before reconcile: %+v err=%v", st1, err)
	}

	rec, err := svc.ReconcileMembershipOrder(context.Background(), wxRes.TradeNo)
	if err != nil || !rec.Settled || rec.Status != "success" {
		t.Fatalf("unexpected reconcile: %+v err=%v", rec, err)
	}

	st2, err := svc.GetMembershipOrderStatus(context.Background(), wxRes.TradeNo)
	if err != nil || !st2.Settled || st2.Status != "success" {
		t.Fatalf("unexpected status after reconcile: %+v err=%v", st2, err)
	}

	// Studio add_seats payload passes validation and routes cleanly, while negative extra_seats is rejected locally.
	addRes, err := svc.StartMembershipCheckout(context.Background(), MembershipCheckoutInput{
		Action:        "add_seats",
		TeamPublicID:  "team_demo_01",
		AddSeats:      3,
		PaymentMethod: "wechat_native",
	})
	if err != nil || addRes.TradeNo != "WXMDESKTOP00000001" {
		t.Fatalf("unexpected add_seats checkout: %+v err=%v", addRes, err)
	}
	neg := -1
	if _, err := svc.StartMembershipCheckout(context.Background(), MembershipCheckoutInput{
		Action:        "subscribe",
		PlanCode:      "studio",
		BillingCycle:  "monthly",
		ExtraSeats:    &neg,
		PaymentMethod: "wechat_native",
	}); err == nil {
		t.Fatal("expected negative extra_seats to be rejected")
	}
}

func TestStartMembershipCheckoutRejectsMaliciousQRPayloads(t *testing.T) {
	svc := newConnectedTopUpTestService(t, func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req["payment_method"] == "wechat_native" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"trade_no":       "WXMBAD0000000001",
					"payment_method": "wechat_native",
					"code_url":       "javascript:alert(1)",
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"success": true,
			"data": map[string]any{
				"trade_no":       "ALMBAD0000000001",
				"payment_method": "alipay_direct",
				"qr_embed": map[string]any{
					"action_url": "https://evil.example/gateway.do?charset=utf-8",
					"fields": map[string]string{
						"app_id":      "123",
						"method":      "alipay.trade.page.pay",
						"sign_type":   "RSA2",
						"sign":        "x",
						"biz_content": `{"qr_pay_mode":"4","qrcode_width":192}`,
					},
				},
			},
		})
	}, nil)

	if _, err := svc.StartMembershipCheckout(context.Background(), MembershipCheckoutInput{
		Action: "subscribe", PlanCode: "pro", BillingCycle: "monthly", PaymentMethod: "wechat_native",
	}); err == nil {
		t.Fatal("expected malicious wechat code_url to be rejected")
	}
	if _, err := svc.StartMembershipCheckout(context.Background(), MembershipCheckoutInput{
		Action: "subscribe", PlanCode: "pro", BillingCycle: "monthly", PaymentMethod: "alipay_direct",
	}); err == nil {
		t.Fatal("expected untrusted alipay action_url to be rejected")
	}
}
