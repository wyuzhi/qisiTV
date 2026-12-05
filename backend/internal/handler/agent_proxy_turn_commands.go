package handler

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"infinite-canvas/backend/internal/app"
	"infinite-canvas/backend/internal/assistantruntime"

	"github.com/gin-gonic/gin"
)

type preparedAssistantTurn struct {
	userID    string
	canvasID  string
	turnID    string
	forwarded []byte
}

func writeHostTurnRejection(c *gin.Context, resp *http.Response) {
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	var rejection struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(payload, &rejection)
	reason := strings.TrimSpace(rejection.Reason)
	// Propagate explicit pre-commit rejection proof from the host (or 413 body_too_large).
	// Preserve admission uncertainty for uncooperative/unexpected failures.
	if strings.EqualFold(strings.TrimSpace(resp.Header.Get("X-Beeftv-Turn-Admission")), "rejected") ||
		(resp.StatusCode == http.StatusRequestEntityTooLarge && reason == "body_too_large") {
		c.Header("X-Beeftv-Turn-Admission", "rejected")
	}
	if reason == "" {
		reason = "host_unreachable"
	}
	c.JSON(resp.StatusCode, gin.H{"code": resp.StatusCode, "reason": reason, "msg": "内置创作助手宿主拒绝了这次对话"})
}

func registerAssistantCommandAndObserveRoutes(
	r gin.IRouter,
	svc agentProxyService,
	host *assistantruntime.Host,
	client *http.Client,
	guard func(*gin.Context, bool) bool,
	requireOwnedCanvas func(*gin.Context, string) (json.RawMessage, bool),
	prepareAssistantTurn func(*gin.Context) (*preparedAssistantTurn, bool),
) {
	// POST /assistant/turns：纯命令式提交回合（短连接 JSON），与只读观测流彻底解耦。
	r.POST("/assistant/turns", func(c *gin.Context) {
		prepared, okPrepared := prepareAssistantTurn(c)
		if !okPrepared {
			return
		}
		settle := false
		defer func() {
			if settle {
				settleAssistantTurn(prepared.turnID, svc)
			}
		}()
		upstream, err := host.NewChildRequest(context.WithoutCancel(c.Request.Context()), http.MethodPost, "/turns",
			strings.NewReader(string(prepared.forwarded)))
		if err != nil {
			settle = true
			c.Header("X-Beeftv-Turn-Admission", "rejected")
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		upstream.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(upstream)
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			settle = true
			writeHostTurnRejection(c, resp)
			return
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxHostJSONBytes+1))
		if int64(len(raw)) > maxHostJSONBytes {
			fail(c, http.StatusBadGateway, app.BadAuthRequest("宿主返回数据过大，请新建对话或精简历史后重试"))
			return
		}
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			fail(c, http.StatusBadGateway, app.BadAuthRequest("宿主返回的不是合法 JSON"))
			return
		}
		if status, _ := decoded["status"].(string); status == "settled" {
			// 先落 Go 回合终态再回包，避免客户端收到 200 后立即读回时竞争未结算行。
			settleAssistantTurn(prepared.turnID, svc)
			if record, okRec := decoded["record"].(map[string]any); okRec {
				recordTurnID := prepared.turnID
				if existingID, okID := record["turnId"].(string); okID && app.ValidAssistantTurnID(existingID) {
					recordTurnID = existingID
				}
				enrichAssistantTurnRecord(record, svc, prepared.userID, prepared.canvasID, recordTurnID)
			}
		}
		ok(c, decoded)
	})

	// GET /assistant/turns/:turnId/stream：纯只读观测流；断连只结束观测，不影响持久回合。
	r.GET("/assistant/turns/:turnId/stream", func(c *gin.Context) {
		if !guard(c, false) {
			return
		}
		if host == nil || host.Endpoint() == "" {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		canvasID := strings.TrimSpace(c.Query("canvasId"))
		if _, allowed := requireOwnedCanvas(c, canvasID); !allowed {
			return
		}
		turnID := strings.TrimSpace(c.Param("turnId"))
		if turnID == "" || !app.ValidAssistantTurnID(turnID) {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("turnId 无效"))
			return
		}
		query := url.Values{"canvasId": {canvasID}, "turnId": {turnID}}
		if sessionID := strings.TrimSpace(c.Query("sessionId")); sessionID != "" {
			if !assistantSessionIDPattern.MatchString(sessionID) {
				fail(c, http.StatusBadRequest, app.BadAuthRequest("sessionId 无效"))
				return
			}
			query.Set("sessionId", sessionID)
		}
		if requestID := strings.TrimSpace(c.Query("requestId")); requestID != "" {
			if !assistantRequestIDPattern.MatchString(requestID) {
				fail(c, http.StatusBadRequest, app.BadAuthRequest("requestId 无效"))
				return
			}
			query.Set("requestId", requestID)
		}
		upstream, err := host.NewChildRequest(c.Request.Context(), http.MethodGet, "/turns/stream?"+query.Encode(), nil)
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		resp, err := client.Do(upstream)
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			payload, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
			var rejection struct {
				Reason string `json:"reason"`
			}
			_ = json.Unmarshal(payload, &rejection)
			reason := strings.TrimSpace(rejection.Reason)
			if reason == "" {
				reason = "host_unreachable"
			}
			c.JSON(resp.StatusCode, gin.H{"code": resp.StatusCode, "reason": reason, "msg": "未能连接助手观测流"})
			return
		}
		userID := c.GetString("agentUserId")
		c.Header("Content-Type", resp.Header.Get("Content-Type"))
		c.Status(resp.StatusCode)
		c.Writer.WriteHeaderNow()
		reader := bufio.NewReaderSize(resp.Body, 32<<10)
		for {
			line, readErr := reader.ReadBytes('\n')
			if assistantTerminalLine(line, turnID) {
				settleAssistantTurn(turnID, svc)
			}
			line = assistantOutputsLine(line, svc, userID, canvasID, turnID)
			if len(line) > 0 {
				if _, writeErr := c.Writer.Write(line); writeErr != nil {
					return
				}
				c.Writer.Flush()
			}
			if readErr != nil {
				return
			}
		}
	})
}
