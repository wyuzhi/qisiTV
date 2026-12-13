package handler

import (
	"net/http"
	"strings"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/kernel"

	"github.com/gin-gonic/gin"
)

func registerBeefTVMembershipRoutes(r *gin.RouterGroup, connections beefTVConnections) {
	r.GET("/beeftv/membership", func(c *gin.Context) {
		if _, err := workspaceForLocalRequest(c, connections); err != nil {
			fail(c, http.StatusUnauthorized, err)
			return
		}
		if !enforceRateLimit(c, "beeftv-membership-info", 60, time.Minute) {
			return
		}
		connection, err := requestBeefTV(c, connections)
		if err != nil {
			failService(c, err)
			return
		}
		info, err := connection.MembershipInfo(c.Request.Context())
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, info)
	})

	r.POST("/beeftv/membership/orders/checkout", func(c *gin.Context) {
		if _, err := workspaceForLocalRequest(c, connections); err != nil {
			fail(c, http.StatusUnauthorized, err)
			return
		}
		if !enforceRateLimit(c, "beeftv-membership-checkout", 20, time.Minute) {
			return
		}
		connection, err := requestBeefTV(c, connections)
		if err != nil {
			failService(c, err)
			return
		}
		var req beeftv.MembershipCheckoutInput
		if err := c.ShouldBindJSON(&req); err != nil {
			failService(c, kernel.BadAuthRequest("会员下单参数格式无效"))
			return
		}
		result, err := connection.StartMembershipCheckout(c.Request.Context(), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})

	r.GET("/beeftv/membership/orders/status", func(c *gin.Context) {
		if _, err := workspaceForLocalRequest(c, connections); err != nil {
			fail(c, http.StatusUnauthorized, err)
			return
		}
		if !enforceRateLimit(c, "beeftv-membership-status", 120, time.Minute) {
			return
		}
		connection, err := requestBeefTV(c, connections)
		if err != nil {
			failService(c, err)
			return
		}
		tradeNo := strings.TrimSpace(c.Query("tradeNo"))
		if tradeNo == "" {
			tradeNo = strings.TrimSpace(c.Query("trade_no"))
		}
		if tradeNo == "" {
			failService(c, kernel.BadAuthRequest("缺少会员订单号"))
			return
		}
		result, err := connection.GetMembershipOrderStatus(c.Request.Context(), tradeNo)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})

	r.POST("/beeftv/membership/orders/reconcile", func(c *gin.Context) {
		if _, err := workspaceForLocalRequest(c, connections); err != nil {
			fail(c, http.StatusUnauthorized, err)
			return
		}
		if !enforceRateLimit(c, "beeftv-membership-reconcile", 60, time.Minute) {
			return
		}
		connection, err := requestBeefTV(c, connections)
		if err != nil {
			failService(c, err)
			return
		}
		var req struct {
			TradeNo    string `json:"tradeNo"`
			TradeNoAlt string `json:"trade_no"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			failService(c, kernel.BadAuthRequest("查单参数格式无效"))
			return
		}
		tradeNo := strings.TrimSpace(req.TradeNo)
		if tradeNo == "" {
			tradeNo = strings.TrimSpace(req.TradeNoAlt)
		}
		if tradeNo == "" {
			failService(c, kernel.BadAuthRequest("缺少会员订单号"))
			return
		}
		result, err := connection.ReconcileMembershipOrder(c.Request.Context(), tradeNo)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
}
