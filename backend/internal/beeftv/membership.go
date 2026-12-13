package beeftv

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"infinite-canvas/backend/internal/kernel"
)

type MembershipPlanView struct {
	Code                 string `json:"code"`
	Name                 string `json:"name"`
	Description          string `json:"description"`
	Scope                string `json:"scope"`
	MonthlyPriceFen      int64  `json:"monthly_price_fen"`
	YearlyPriceFen       int64  `json:"yearly_price_fen"`
	ExtraSeatMonthlyFen  int64  `json:"extra_seat_monthly_fen"`
	ExtraSeatYearlyFen   int64  `json:"extra_seat_yearly_fen"`
	StorageLimitBytes    int64  `json:"storage_limit_bytes"`
	MonthlyDownloadBytes int64  `json:"monthly_download_bytes"`
	VersionHistoryDays   int    `json:"version_history_days"`
	IncludedSeats        int    `json:"included_seats"`
	MaxSeats             int    `json:"max_seats"`
}

type MembershipPaymentMethod struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

type MembershipActiveSummary struct {
	PlanCode             string `json:"plan_code"`
	PlanName             string `json:"plan_name"`
	Scope                string `json:"scope,omitempty"`
	Status               string `json:"status"`
	BillingCycle         string `json:"billing_cycle,omitempty"`
	SeatLimit            int    `json:"seat_limit,omitempty"`
	ExtraSeats           int    `json:"extra_seats,omitempty"`
	StorageLimitBytes    int64  `json:"storage_limit_bytes,omitempty"`
	MonthlyDownloadBytes int64  `json:"monthly_download_bytes,omitempty"`
	VersionHistoryDays   int    `json:"version_history_days,omitempty"`
	CurrentPeriodEnd     int64  `json:"current_period_end,omitempty"`
}

type MembershipTeamBrief struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Status   string `json:"status,omitempty"`
	SeatUsed int    `json:"seat_used,omitempty"`
}

type MembershipTeamItem struct {
	Team       MembershipTeamBrief      `json:"team"`
	MyRole     string                   `json:"my_role"`
	Membership *MembershipActiveSummary `json:"membership,omitempty"`
}

type MembershipOrderView struct {
	TradeNo             string `json:"trade_no"`
	Action              string `json:"action"`
	PlanCode            string `json:"plan_code"`
	PlanName            string `json:"plan_name"`
	BillingCycle        string `json:"billing_cycle"`
	TeamPublicID        string `json:"team_public_id,omitempty"`
	CreatedTeamPublicID string `json:"created_team_public_id,omitempty"`
	TeamName            string `json:"team_name,omitempty"`
	ExtraSeats          int    `json:"extra_seats,omitempty"`
	AddSeats            int    `json:"add_seats,omitempty"`
	AmountFen           int64  `json:"amount_fen"`
	AmountCNY           string `json:"amount_cny"`
	PaymentMethod       string `json:"payment_method"`
	Status              string `json:"status"`
	ExpiresAt           int64  `json:"expires_at,omitempty"`
	CreateTime          int64  `json:"create_time,omitempty"`
	CompleteTime        int64  `json:"complete_time,omitempty"`
}

type MembershipOverview struct {
	Plans              []MembershipPlanView      `json:"plans"`
	PersonalMembership *MembershipActiveSummary  `json:"personal_membership,omitempty"`
	Teams              []MembershipTeamItem      `json:"teams"`
	PaymentMethods     []MembershipPaymentMethod `json:"payment_methods"`
	MembershipOrders   []MembershipOrderView     `json:"membership_orders"`
}

type MembershipCheckoutInput struct {
	Action        string `json:"action"`
	PlanCode      string `json:"plan_code,omitempty"`
	BillingCycle  string `json:"billing_cycle,omitempty"`
	TeamPublicID  string `json:"team_public_id,omitempty"`
	TeamName      string `json:"team_name,omitempty"`
	ExtraSeats    *int   `json:"extra_seats,omitempty"`
	AddSeats      int    `json:"add_seats,omitempty"`
	PaymentMethod string `json:"payment_method"`
}

type MembershipCheckoutResult struct {
	TradeNo       string               `json:"tradeNo"`
	PaymentMethod string               `json:"paymentMethod"`
	AmountFen     int64                `json:"amountFen"`
	AmountCNY     string               `json:"amountCny"`
	Description   string               `json:"description"`
	QRCodeURL     string               `json:"qrCodeUrl,omitempty"`
	QREmbed       *TopUpEmbedForm      `json:"qrEmbed,omitempty"`
	ExpiresAt     string               `json:"expiresAt,omitempty"`
	Order         *MembershipOrderView `json:"order,omitempty"`
}

type MembershipOrderStatusResult struct {
	TradeNo string               `json:"tradeNo"`
	Status  string               `json:"status"`
	Settled bool                 `json:"settled"`
	Order   *MembershipOrderView `json:"order,omitempty"`
}

type MembershipOrderReconcileResult struct {
	Status     string               `json:"status"`
	Settled    bool                 `json:"settled"`
	RetryAfter int                  `json:"retryAfter,omitempty"`
	Message    string               `json:"message,omitempty"`
	Order      *MembershipOrderView `json:"order,omitempty"`
}

func (s *Service) MembershipInfo(ctx context.Context) (MembershipOverview, error) {
	status, raw, err := s.authedJSONRequest(ctx, 12*time.Second, http.MethodGet, "/beeftv/membership", nil)
	if err != nil {
		return MembershipOverview{}, err
	}
	if status != http.StatusOK {
		return MembershipOverview{}, s.mapUpstreamStatusError(status, raw, "读取云同步会员信息失败")
	}
	var envelope struct {
		Success bool               `json:"success"`
		Message string             `json:"message"`
		Data    MembershipOverview `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return MembershipOverview{}, kernel.WrapAppError(http.StatusBadGateway, "云同步会员响应格式异常", err)
	}
	if !envelope.Success {
		return MembershipOverview{}, s.mapUpstreamEnvelopeError(raw, firstNonEmpty(envelope.Message, "读取云同步会员信息失败"))
	}
	out := envelope.Data
	if out.Plans == nil {
		out.Plans = []MembershipPlanView{}
	}
	if out.Teams == nil {
		out.Teams = []MembershipTeamItem{}
	}
	if out.PaymentMethods == nil {
		out.PaymentMethods = []MembershipPaymentMethod{}
	}
	if out.MembershipOrders == nil {
		out.MembershipOrders = []MembershipOrderView{}
	}
	return out, nil
}

func (s *Service) StartMembershipCheckout(ctx context.Context, input MembershipCheckoutInput) (MembershipCheckoutResult, error) {
	action := strings.ToLower(strings.TrimSpace(input.Action))
	if action == "" {
		action = "subscribe"
	}
	if action != "subscribe" && action != "add_seats" {
		return MembershipCheckoutResult{}, kernel.BadAuthRequest("不支持的会员订单类型")
	}
	method := strings.ToLower(strings.TrimSpace(input.PaymentMethod))
	if method != "wechat_native" && method != "alipay_direct" {
		return MembershipCheckoutResult{}, kernel.BadAuthRequest("请选择微信支付或支付宝")
	}
	payload := map[string]any{
		"action":         action,
		"payment_method": method,
	}
	if action == "subscribe" {
		planCode := strings.ToLower(strings.TrimSpace(input.PlanCode))
		if planCode == "" || planCode == "free" {
			return MembershipCheckoutResult{}, kernel.BadAuthRequest("请选择要开通或续费的付费会员方案")
		}
		cycle := strings.ToLower(strings.TrimSpace(input.BillingCycle))
		if cycle != "monthly" && cycle != "yearly" {
			return MembershipCheckoutResult{}, kernel.BadAuthRequest("请选择按月付或按年付")
		}
		payload["plan_code"] = planCode
		payload["billing_cycle"] = cycle
		if strings.TrimSpace(input.TeamPublicID) != "" {
			payload["team_public_id"] = strings.TrimSpace(input.TeamPublicID)
		}
		if strings.TrimSpace(input.TeamName) != "" {
			payload["team_name"] = strings.TrimSpace(input.TeamName)
		}
		if input.ExtraSeats != nil {
			if *input.ExtraSeats < 0 {
				return MembershipCheckoutResult{}, kernel.BadAuthRequest("额外席位数不能为负数")
			}
			payload["extra_seats"] = *input.ExtraSeats
		}
	} else {
		if strings.TrimSpace(input.TeamPublicID) == "" || input.AddSeats <= 0 {
			return MembershipCheckoutResult{}, kernel.BadAuthRequest("请选择目标团队并输入有效的增购席位数")
		}
		payload["team_public_id"] = strings.TrimSpace(input.TeamPublicID)
		payload["add_seats"] = input.AddSeats
	}

	status, raw, err := s.authedJSONRequest(ctx, 15*time.Second, http.MethodPost, "/beeftv/membership/orders/checkout", payload)
	if err != nil {
		return MembershipCheckoutResult{}, err
	}
	if status != http.StatusOK {
		return MembershipCheckoutResult{}, s.mapUpstreamStatusError(status, raw, "创建会员订单失败")
	}
	var envelope struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
		Data    struct {
			TradeNo       string               `json:"trade_no"`
			PaymentMethod string               `json:"payment_method"`
			AmountFen     int64                `json:"amount_fen"`
			AmountCNY     string               `json:"amount_cny"`
			Description   string               `json:"description"`
			CodeURL       string               `json:"code_url"`
			QREmbed       json.RawMessage      `json:"qr_embed"`
			ExpiresAt     string               `json:"expires_at"`
			Order         *MembershipOrderView `json:"order"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return MembershipCheckoutResult{}, kernel.WrapAppError(http.StatusBadGateway, "会员下单响应格式异常", err)
	}
	if !envelope.Success {
		return MembershipCheckoutResult{}, s.mapUpstreamEnvelopeError(raw, firstNonEmpty(envelope.Message, "创建会员订单失败"))
	}
	d := envelope.Data
	tradeNo := strings.TrimSpace(d.TradeNo)
	if tradeNo == "" {
		return MembershipCheckoutResult{}, kernel.NewAppError(http.StatusBadGateway, "会员下单响应缺少订单号")
	}
	resolvedMethod := firstNonEmpty(strings.ToLower(strings.TrimSpace(d.PaymentMethod)), method)
	result := MembershipCheckoutResult{
		TradeNo:       tradeNo,
		PaymentMethod: resolvedMethod,
		AmountFen:     d.AmountFen,
		AmountCNY:     strings.TrimSpace(d.AmountCNY),
		Description:   strings.TrimSpace(d.Description),
		ExpiresAt:     strings.TrimSpace(d.ExpiresAt),
		Order:         d.Order,
	}
	switch resolvedMethod {
	case "wechat_native":
		qrURL, ok := validateWeChatQRCodeURL(d.CodeURL)
		if !ok {
			return MembershipCheckoutResult{}, kernel.NewAppError(http.StatusBadGateway, "微信支付二维码链接异常，请稍后重试")
		}
		result.QRCodeURL = qrURL
	case "alipay_direct":
		actionURL, fields, ok := parseOptionalQREmbed(d.QREmbed)
		if !ok {
			return MembershipCheckoutResult{}, kernel.NewAppError(http.StatusBadGateway, "支付宝内嵌二维码数据缺失，请稍后重试")
		}
		embedForm, ok := validateAlipayQREmbedForm(s.Origin(), actionURL, fields)
		if !ok {
			return MembershipCheckoutResult{}, kernel.NewAppError(http.StatusBadGateway, "支付宝内嵌二维码校验失败，请稍后重试")
		}
		result.QREmbed = embedForm
	default:
		return MembershipCheckoutResult{}, kernel.NewAppError(http.StatusBadGateway, "不支持的会员支付方式："+resolvedMethod)
	}
	return result, nil
}

func (s *Service) GetMembershipOrderStatus(ctx context.Context, tradeNo string) (MembershipOrderStatusResult, error) {
	trimmed := strings.TrimSpace(tradeNo)
	if trimmed == "" {
		return MembershipOrderStatusResult{}, kernel.BadAuthRequest("会员订单号不能为空")
	}
	path := "/beeftv/membership/orders/status?trade_no=" + url.QueryEscape(trimmed)
	status, raw, err := s.authedJSONRequest(ctx, 8*time.Second, http.MethodGet, path, nil)
	if err != nil {
		return MembershipOrderStatusResult{}, err
	}
	if status != http.StatusOK {
		return MembershipOrderStatusResult{}, s.mapUpstreamStatusError(status, raw, "查询会员订单状态失败")
	}
	var envelope struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
		Data    struct {
			TradeNo string               `json:"trade_no"`
			Status  string               `json:"status"`
			Settled bool                 `json:"settled"`
			Order   *MembershipOrderView `json:"order"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return MembershipOrderStatusResult{}, kernel.WrapAppError(http.StatusBadGateway, "会员订单状态响应格式异常", err)
	}
	if !envelope.Success {
		return MembershipOrderStatusResult{}, s.mapUpstreamEnvelopeError(raw, firstNonEmpty(envelope.Message, "查询会员订单状态失败"))
	}
	return MembershipOrderStatusResult{
		TradeNo: firstNonEmpty(strings.TrimSpace(envelope.Data.TradeNo), trimmed),
		Status:  strings.TrimSpace(envelope.Data.Status),
		Settled: envelope.Data.Settled || strings.EqualFold(strings.TrimSpace(envelope.Data.Status), "success"),
		Order:   envelope.Data.Order,
	}, nil
}

func (s *Service) ReconcileMembershipOrder(ctx context.Context, tradeNo string) (MembershipOrderReconcileResult, error) {
	trimmed := strings.TrimSpace(tradeNo)
	if trimmed == "" {
		return MembershipOrderReconcileResult{}, kernel.BadAuthRequest("会员订单号不能为空")
	}
	status, raw, err := s.authedJSONRequest(ctx, 12*time.Second, http.MethodPost, "/beeftv/membership/orders/reconcile", map[string]string{
		"trade_no": trimmed,
	})
	if err != nil {
		return MembershipOrderReconcileResult{}, err
	}
	if status != http.StatusOK {
		return MembershipOrderReconcileResult{}, s.mapUpstreamStatusError(status, raw, "查单确认会员订单失败")
	}
	var envelope struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
		Data    struct {
			Status     string               `json:"status"`
			Settled    bool                 `json:"settled"`
			RetryAfter int                  `json:"retry_after"`
			Message    string               `json:"message"`
			Order      *MembershipOrderView `json:"order"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return MembershipOrderReconcileResult{}, kernel.WrapAppError(http.StatusBadGateway, "会员查单响应格式异常", err)
	}
	if !envelope.Success {
		return MembershipOrderReconcileResult{}, s.mapUpstreamEnvelopeError(raw, firstNonEmpty(envelope.Message, "查单确认会员订单失败"))
	}
	return MembershipOrderReconcileResult{
		Status:     strings.TrimSpace(envelope.Data.Status),
		Settled:    envelope.Data.Settled || strings.EqualFold(strings.TrimSpace(envelope.Data.Status), "success"),
		RetryAfter: envelope.Data.RetryAfter,
		Message:    strings.TrimSpace(envelope.Data.Message),
		Order:      envelope.Data.Order,
	}, nil
}
