package handler

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"qisitv/backend/internal/agentops"
	"qisitv/backend/internal/app"
	"qisitv/backend/internal/assistantruntime"
	"qisitv/backend/internal/operations"
	"qisitv/backend/internal/skills"
	httptransport "qisitv/backend/internal/transport/http"
)

type agentProxyService interface {
	workspaceOwners
	ownerCredentialDirs
	assistantSettingsService
	assistantOutputsService
	assistantRuntimeRouteService
	assistantContinuationService
	assistantContinuationIntentService
	assistantSkillScriptService
	assistantReferenceService
	ConfirmAssistantProduction(userID, turnID string, input app.AssistantProductionConfirmation) (any, error)
	ListGenerationOrders(userID, canvasID string) ([]operations.GenerationOrder, error)
	ApproveGenerationOrder(userID, proposalID, approvedBy string) (any, error)
	ValidateAssistantAttachments(userID, canvasID string, items []app.AssistantAttachment) error
	ValidateAgentSkills(userID string, pins []skills.Pin) ([]skills.Pin, error)
}

// agentProxyMaxBody 限制转发体积；解析失败或超限都按真实失败返回。
const agentProxyMaxBody = 64 << 10

// agentProductionConfirmMaxBody 放宽整片制作确认请求体上限，支持任意大批量生成方案。
const agentProductionConfirmMaxBody = 8 << 20

// agentAssistantTurnMaxBody 放宽创作助手对话回合请求体上限，支持整集剧本与完整制作指令，同时防止异常大包耗尽本机内存。
const agentAssistantTurnMaxBody = 8 << 20

// maxHostJSONBytes 限制从本机助手宿主读取单个 JSON 响应的上限（覆盖 /history 与回放长提示词的 /turns）。
const maxHostJSONBytes = 32 << 20

// hostStartGrace 是宿主从拉起到健康的宽限期：这段时间里状态是「正在启动」而不是「不可达」。
const hostStartGrace = assistantruntime.DefaultReadyTimeout

// agentHostClient 不跟随重定向：避免宿主凭据被转发到其他地址。
func agentHostClient(host *assistantruntime.Host, timeout time.Duration) *http.Client {
	return host.HTTPClient(timeout)
}

// assistantHostOpsURL 用请求自身的 Host 推导操作层基址：桌面形态监听随机端口，猜端口会指向别处。
func assistantHostOpsURL(c *gin.Context) string {
	return "http://" + c.Request.Host + "/api"
}

func assistantLaunchToken(c *gin.Context) string {
	return strings.TrimSpace(c.GetHeader(httptransport.LaunchTokenHeader))
}

// assistantChatHeaderTimeout 只限制等宿主开始回应的时间：此前宿主要读取附件并确认回合归属。
const assistantChatHeaderTimeout = 10 * time.Minute

// assistantChatClient 不设整体超时：http.Client.Timeout 也会截断响应体，而 NDJSON 流要持续到
// 官方回合结束（含模型自动重试与退避）。浏览器离开不取消上游，宿主进程结束时连接随之关闭。
func assistantChatClient(host *assistantruntime.Host, headerTimeout time.Duration) *http.Client {
	return host.StreamHTTPClient(headerTimeout)
}

// newTurnID 是一轮对话的稳定标识：按轮撤销与历史都以此为准。
func newTurnID() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return hex.EncodeToString([]byte(time.Now().UTC().Format("20060102150405.000000000")))
	}
	return hex.EncodeToString(buf)
}

// assistantSessionIDPattern 覆盖 durable:<uuid> 与旧会话标识；归属由宿主按画布目录核对。
var assistantSessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_:-]{1,128}$`)

// readAssistantBody 读取并解析小型 JSON 请求体，返回原文与解析结果（原文用于原样转给宿主）。
func readAssistantBody[T any](c *gin.Context, shape T) ([]byte, T, bool) {
	return readAssistantBodyLimit(c, shape, agentProxyMaxBody)
}

func readAssistantBodyLimit[T any](c *gin.Context, shape T, maxBytes int64) ([]byte, T, bool) {
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, maxBytes+1))
	if err != nil {
		fail(c, http.StatusBadRequest, app.BadAuthRequest("请求体读取失败"))
		return nil, shape, false
	}
	if int64(len(body)) > maxBytes {
		c.JSON(http.StatusRequestEntityTooLarge, gin.H{"code": http.StatusRequestEntityTooLarge, "reason": "body_too_large", "msg": "请求体超过限制"})
		return nil, shape, false
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		body = []byte("{}")
	}
	if err := json.Unmarshal(body, &shape); err != nil {
		fail(c, http.StatusBadRequest, app.BadAuthRequest("请求体不是合法 JSON"))
		return nil, shape, false
	}
	return body, shape, true
}

// RegisterAgentProxyRoutes 让浏览器通过同源后端使用内置创作助手：
// 页面只发业务消息，宿主凭据由后端注入；宿主不可用时返回明确状态而不是空回复。
func RegisterAgentProxyRoutes(r gin.IRouter, svc agentProxyService, clients *agentops.ClientRegistry, ui *uiSessionStore, host *assistantruntime.Host, readDBs ...*gorm.DB) {
	var summaryReadDB *gorm.DB
	if len(readDBs) > 0 && readDBs[0] != nil {
		summaryReadDB = readDBs[0]
	}
	client := assistantChatClient(host, assistantChatHeaderTimeout)
	registerAssistantRuntimeRoutes(r, svc, host)

	guard := func(c *gin.Context, requireWrite bool) bool {
		// 与 /agent-ops 完全相同的来源校验：Host/RemoteAddr/Origin 都必须是本机且同源。
		if !isLoopbackRequest(c.Request) {
			c.JSON(http.StatusForbidden, gin.H{"code": http.StatusForbidden, "reason": "forbidden", "msg": "内置助手入口只接受本机同源请求"})
			return false
		}
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return false
		}
		c.Set("agentUserId", user.ID)
		// 身份校验：必须是内置 UI 会话或已登记客户端；CSRF 只是附加约束。
		readOnly, identity, authed, reason := resolveAgentCapability(c, svc, clients, ui, user.ID)
		if !authed {
			c.JSON(http.StatusForbidden, gin.H{"code": http.StatusForbidden, "reason": "unauthenticated", "msg": reason})
			return false
		}
		c.Set("agentIdentity", identity)
		if requireWrite && readOnly {
			// 已登记的只读客户端（或声明只读的调用）不能借代理拿到宿主写权限。
			c.JSON(http.StatusForbidden, gin.H{"code": http.StatusForbidden, "reason": "read_only_client", "msg": "只读客户端不能通过内置助手发起写操作"})
			return false
		}
		return true
	}

	// 助手行为设置改变脚本确认方式，写入必须与助手入口共用同一套身份与只读校验。
	RegisterAssistantSettingsRoutes(r, svc, guard)
	// 助手个性化说明（AGENTS.md）与快捷指令模板（prompts/*.md），仅限工作区数据目录内读写。
	RegisterAssistantPersonalizationRoutes(r, svc, guard)
	// 内置助手直连的外部 MCP 服务配置（经 @earendil-works/pi-mcp 接入）。
	RegisterAssistantMCPRoutes(r, svc, host, func(c *gin.Context) bool {
		if !guard(c, false) {
			return false
		}
		// Server profiles can launch local processes and hold service credentials.
		// Only the interactive workspace UI may view or administer them.
		if strings.TrimSpace(c.GetHeader("X-Beeftv-Client")) != "" {
			c.JSON(http.StatusForbidden, gin.H{"code": http.StatusForbidden, "reason": "ui_session_required", "msg": "请通过 qisiTV 界面管理助手的 MCP 服务"})
			return false
		}
		return true
	})

	hostOpsURL := assistantHostOpsURL
	launchToken := assistantLaunchToken

	unavailable := func(c *gin.Context, reason string) {
		ok(c, gin.H{"available": false, "reason": reason})
	}

	status := func(c *gin.Context) {
		if host == nil {
			unavailable(c, "host_unreachable")
			return
		}
		provider, reason := host.ResolveProvider()
		if reason != "" {
			unavailable(c, reason)
			return
		}
		modelInfo := gin.H{"id": provider.Model, "channelId": provider.ChannelID, "channelName": provider.ChannelName}
		state := host.State()
		if state.Starting {
			ok(c, gin.H{"available": false, "reason": "host_starting", "model": modelInfo})
			return
		}
		health := host.Probe(c.Request.Context())
		state = host.State()
		if health.OK {
			providerChanged := state.Fingerprint != "" && state.Fingerprint != provider.Fingerprint()
			if providerChanged || host.NeedsRestart(provider) {
				if health.Busy {
					if providerChanged {
						ok(c, gin.H{"available": false, "reason": "host_busy", "model": gin.H{"id": health.Model}})
						return
					}
					if len(health.SupportedThinkingLevels) > 0 {
						modelInfo["supportedThinkingLevels"] = health.SupportedThinkingLevels
					}
					ok(c, gin.H{"available": true, "model": modelInfo})
					return
				}
				if err := host.RestartAsync(provider, hostOpsURL(c), launchToken(c)); err != nil {
					unavailable(c, "host_start_failed")
					return
				}
				ok(c, gin.H{"available": false, "reason": "host_starting", "model": modelInfo})
				return
			}
			if len(health.SupportedThinkingLevels) > 0 {
				modelInfo["supportedThinkingLevels"] = health.SupportedThinkingLevels
			}
			ok(c, gin.H{"available": true, "model": modelInfo})
			return
		}
		if state.Starting {
			ok(c, gin.H{"available": false, "reason": "host_starting", "model": modelInfo})
			return
		}
		if state.Running {
			// 探测超时或失败不是空闲证据，不能授权杀掉仍在跑的子进程。
			// 用户显式 POST /assistant/host/restart 才是重试。
			if time.Since(state.LaunchedAt) < hostStartGrace {
				ok(c, gin.H{"available": false, "reason": "host_starting", "model": modelInfo})
				return
			}
			ok(c, gin.H{"available": false, "reason": "host_unreachable", "model": modelInfo})
			return
		}
		launched, err := host.EnsureAsync(provider, hostOpsURL(c), launchToken(c))
		if err != nil {
			ok(c, gin.H{"available": false, "reason": "host_start_failed", "model": modelInfo})
			return
		}
		if launched || (state.Running && time.Since(state.LaunchedAt) < hostStartGrace) {
			ok(c, gin.H{"available": false, "reason": "host_starting", "model": modelInfo})
			return
		}
		ok(c, gin.H{"available": false, "reason": "host_unreachable", "model": modelInfo})
	}
	guardedStatus := func(c *gin.Context) {
		// 状态查询不含任何凭据，只做本机同源校验：面板需要它在未签发会话时也能显示"未就绪"。
		if !isLoopbackRequest(c.Request) {
			c.JSON(http.StatusForbidden, gin.H{"code": http.StatusForbidden, "reason": "forbidden"})
			return
		}
		status(c)
	}
	r.GET("/assistant/status", guardedStatus)
	r.GET("/assistant/health", guardedStatus)

	r.POST("/assistant/host/restart", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		if missingAssistantHost(c, host) {
			return
		}
		provider, reason := host.ResolveProvider()
		if reason != "" {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": reason,
				"msg": "助手模型或凭据还没准备好"})
			return
		}
		if err := host.Restart(provider, hostOpsURL(c), launchToken(c)); err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_start_failed", "msg": err.Error()})
			return
		}
		ok(c, gin.H{"restarted": true})
	})

	// hostJSONWithTimeout 把一次 JSON 请求转给宿主并原样回传业务结果；宿主凭据只在这里注入。
	hostJSONWithTimeout := func(c *gin.Context, method, path string, body []byte, timeout time.Duration) {
		if host == nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		var reader io.Reader
		if body != nil {
			reader = strings.NewReader(string(body))
		}
		upstream, err := host.NewChildRequest(c.Request.Context(), method, path, reader)
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		upstream.Header.Set("Content-Type", "application/json")
		resp, err := agentHostClient(host, timeout).Do(upstream)
		if err != nil {
			var netErr net.Error
			if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
				c.JSON(http.StatusGatewayTimeout, gin.H{"code": http.StatusGatewayTimeout, "reason": "host_timeout",
					"msg": "内置创作助手处理超时"})
				return
			}
			c.JSON(http.StatusServiceUnavailable, gin.H{"code": http.StatusServiceUnavailable, "reason": "host_unreachable",
				"msg": "内置创作助手宿主未运行"})
			return
		}
		defer resp.Body.Close()
		payload, _ := io.ReadAll(io.LimitReader(resp.Body, maxHostJSONBytes+1))
		if int64(len(payload)) > maxHostJSONBytes {
			fail(c, http.StatusBadGateway, app.BadAuthRequest("宿主返回数据过大，请新建对话或精简历史后重试"))
			return
		}
		var decoded any
		if err := json.Unmarshal(payload, &decoded); err != nil {
			fail(c, http.StatusBadGateway, app.BadAuthRequest("宿主返回的不是合法 JSON"))
			return
		}
		if resp.StatusCode/100 != 2 {
			reason := "host_unreachable"
			if body, isObject := decoded.(map[string]any); isObject {
				if value, found := body["reason"].(string); found && value != "" {
					reason = value
				}
			}
			c.JSON(resp.StatusCode, gin.H{"code": resp.StatusCode, "reason": reason, "msg": "内置创作助手宿主拒绝了该请求"})
			return
		}
		if strings.HasPrefix(path, "/history?") {
			if history, ok := decoded.(map[string]any); ok {
				installed := installedSkillLabels(svc, c.GetString("agentUserId"))
				turns, _ := history["turns"].([]any)
				for _, value := range turns {
					if turn, ok := value.(map[string]any); ok {
						delete(turn, "proposalsInvalidated")
						turnID, _ := turn["turnId"].(string)
						outputs, err := svc.AssistantTurnOutputs(c.GetString("agentUserId"), strings.TrimSpace(c.Query("canvasId")), turnID)
						if err != nil {
							failService(c, err)
							return
						}
						turn["outputs"] = outputs
						state, err := svc.ReadAssistantTurnHistoryState(c.GetString("agentUserId"), strings.TrimSpace(c.Query("canvasId")), turnID)
						if err != nil {
							failService(c, err)
							return
						}
						var pins []skills.Pin
						if state != nil {
							turn["proposalsInvalidated"] = state.ContinuationInvalidated
							turn["undone"] = state.Undone
							turn["change"] = state.Change
							turn["permissionMode"] = state.PermissionMode
							pins = state.SkillPins
						} else if assistantTurnHasProposals(turn) {
							// Proposals without a local receipt cannot be run.
							turn["proposalsInvalidated"] = true
						}
						if scriptProposals, spErr := operations.ListTurnSkillScriptProposals(svc.Database(), c.GetString("agentUserId"), strings.TrimSpace(c.Query("canvasId")), turnID); spErr == nil && len(scriptProposals) > 0 {
							turn["scriptProposals"] = scriptProposals
						}
						labelAssistantSkills(turn, pins, installed)
					}
				}
				if active, ok := history["active"].(map[string]any); ok {
					turnID, _ := active["turnId"].(string)
					state, err := svc.ReadAssistantTurnHistoryState(c.GetString("agentUserId"), strings.TrimSpace(c.Query("canvasId")), turnID)
					if err != nil {
						failService(c, err)
						return
					}
					var pins []skills.Pin
					if state != nil {
						pins = state.SkillPins
					}
					labelAssistantSkills(active, pins, installed)
				}
				historyCanvasID := strings.TrimSpace(c.Query("canvasId"))
				historySessionID, _ := history["sessionId"].(string)
				if historySessionID == "" {
					historySessionID = strings.TrimSpace(c.Query("sessionId"))
				}
				if db := svc.Database(); db != nil && historyCanvasID != "" {
					if mandate, mErr := operations.FindActiveMandateInTx(db, c.GetString("agentUserId"), historyCanvasID, historySessionID, time.Now().UTC()); mErr == nil && mandate != nil {
						history["activeMandate"] = operations.ProjectProductionMandate(*mandate)
					}
					if approvals, aErr := operations.ListPendingToolApprovalsInTx(db, c.GetString("agentUserId"), historyCanvasID, historySessionID); aErr == nil && len(approvals) > 0 {
						history["pendingApprovals"] = approvals
						if active, ok := history["active"].(map[string]any); ok {
							active["pendingApprovals"] = approvals
						}
					}
				}
			}
		}
		ok(c, decoded)
	}
	hostJSON := func(c *gin.Context, method, path string, body []byte) {
		hostJSONWithTimeout(c, method, path, body, 30*time.Second)
	}

	// requireOwnedCanvas 先验证范围：只能操作当前用户确实拥有的画布，再转发给宿主。
	requireOwnedCanvas := func(c *gin.Context, canvasID string) (json.RawMessage, bool) {
		if strings.TrimSpace(canvasID) == "" {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("canvasId 必填"))
			return nil, false
		}
		raw, err := svc.CanvasService().UserCanvasProject(c.GetString("agentUserId"), canvasID)
		if err != nil {
			fail(c, http.StatusNotFound, app.BadAuthRequest("画布不存在或不属于当前工作区"))
			return nil, false
		}
		return raw, true
	}

	registerAssistantSkillContextRoutes(r, svc, guard, hostJSON)
	registerAssistantContinuationRoutes(r, svc, guard)
	registerAssistantSkillScriptRoutes(r, svc, host, guard, requireOwnedCanvas)
	registerAssistantMandateRoutes(r, svc, host, guard, requireOwnedCanvas)
	r.GET("/assistant/sessions", func(c *gin.Context) {
		if !guard(c, false) {
			return
		}
		canvasID := strings.TrimSpace(c.Query("canvasId"))
		if _, allowed := requireOwnedCanvas(c, canvasID); !allowed {
			return
		}
		hostJSON(c, http.MethodGet, "/sessions?canvasId="+url.QueryEscape(canvasID), nil)
	})

	r.POST("/assistant/sessions", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		body, payload, valid := readAssistantBody(c, struct {
			CanvasID string `json:"canvasId"`
		}{})
		if !valid {
			return
		}
		if _, allowed := requireOwnedCanvas(c, payload.CanvasID); !allowed {
			return
		}
		if !stopAssistantContinuationsForIntent(c, svc, host, payload.CanvasID, "") {
			return
		}
		hostJSON(c, http.MethodPost, "/sessions", body)
	})

	r.POST("/assistant/sessions/activate", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		body, payload, valid := readAssistantBody(c, struct {
			CanvasID  string `json:"canvasId"`
			SessionID string `json:"sessionId"`
		}{})
		if !valid {
			return
		}
		if _, allowed := requireOwnedCanvas(c, payload.CanvasID); !allowed {
			return
		}
		if !stopAssistantContinuationsForIntent(c, svc, host, payload.CanvasID, "") {
			return
		}
		hostJSON(c, http.MethodPost, "/sessions/activate", body)
	})

	r.POST("/assistant/sessions/fork", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		body, payload, valid := readAssistantBody(c, struct {
			CanvasID  string `json:"canvasId"`
			SessionID string `json:"sessionId"`
			TurnID    string `json:"turnId"`
		}{})
		if !valid {
			return
		}
		if _, allowed := requireOwnedCanvas(c, payload.CanvasID); !allowed {
			return
		}
		if !assistantSessionIDPattern.MatchString(strings.TrimSpace(payload.SessionID)) || strings.TrimSpace(payload.TurnID) == "" {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("请指定要分叉的会话和轮次"))
			return
		}
		if !stopAssistantContinuationsForIntent(c, svc, host, payload.CanvasID, "") {
			return
		}
		hostJSON(c, http.MethodPost, "/sessions/fork", body)
	})

	r.DELETE("/assistant/sessions/:sessionId", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		canvasID := strings.TrimSpace(c.Query("canvasId"))
		sessionID := strings.TrimSpace(c.Param("sessionId"))
		if canvasID == "" {
			_, payload, valid := readAssistantBody(c, struct {
				CanvasID string `json:"canvasId"`
			}{})
			if !valid {
				return
			}
			canvasID = strings.TrimSpace(payload.CanvasID)
		}
		if !assistantSessionIDPattern.MatchString(sessionID) {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("sessionId 无效"))
			return
		}
		if _, allowed := requireOwnedCanvas(c, canvasID); !allowed {
			return
		}
		if !stopAssistantContinuationsForIntent(c, svc, host, canvasID, sessionID) {
			return
		}
		_ = operations.RevokeSessionScriptAllows(svc.Database(), c.GetString("agentUserId"), canvasID, sessionID)
		svc.SkillsDomain().CancelScriptRuns(canvasID, sessionID, "")
		if host != nil && host.TaskWaits() != nil {
			host.TaskWaits().Cancel(canvasID, sessionID, 0)
		}
		body, _ := json.Marshal(map[string]string{"canvasId": canvasID, "sessionId": sessionID})
		hostJSON(c, http.MethodDelete, "/sessions", body)
	})

	r.GET("/assistant/active-summary", func(c *gin.Context) {
		if !guard(c, false) {
			return
		}
		userID := c.GetString("agentUserId")
		type activeSessionSummary struct {
			CanvasID             string         `json:"canvasId"`
			SessionID            string         `json:"sessionId,omitempty"`
			TurnID               string         `json:"turnId,omitempty"`
			Busy                 bool           `json:"busy"`
			Phase                string         `json:"phase"`
			Lifecycle            map[string]any `json:"lifecycle,omitempty"`
			ParkedCount          int            `json:"parkedCount,omitempty"`
			PendingApprovalCount int            `json:"pendingApprovalCount,omitempty"`
		}
		sessions := make([]activeSessionSummary, 0)
		approvals := make([]operations.ToolApprovalRecord, 0)
		activeTasks := make([]operations.ActiveCanvasTaskCount, 0)
		conversationCanvasIDs := make([]string, 0)
		canvasSvc := svc.CanvasService()
		if canvasSvc == nil {
			ok(c, gin.H{
				"sessions":              sessions,
				"pendingApprovals":      approvals,
				"activeTasks":           activeTasks,
				"conversationCanvasIds": conversationCanvasIDs,
			})
			return
		}
		type ownedCanvasMeta struct {
			ok  bool
			rev int64
		}
		ownedCache := map[string]ownedCanvasMeta{}
		lookupOwnedCanvas := func(cid string) (int64, bool) {
			if meta, seen := ownedCache[cid]; seen {
				return meta.rev, meta.ok
			}
			rev, ownErr := canvasSvc.UserCanvasProjectRevision(userID, cid)
			meta := ownedCanvasMeta{ok: ownErr == nil, rev: rev}
			ownedCache[cid] = meta
			return meta.rev, meta.ok
		}
		isOwnedCanvas := func(cid string) bool {
			_, owned := lookupOwnedCanvas(cid)
			return owned
		}
		byCanvas := map[string]int{}
		hostReachable := true
		if host != nil && host.State().Running {
			hostReachable = false
			if upstream, err := host.NewChildRequest(c.Request.Context(), http.MethodGet, "/active-summary", nil); err == nil {
				if resp, err := agentHostClient(host, 2*time.Second).Do(upstream); err == nil {
					defer resp.Body.Close()
					if resp.StatusCode/100 == 2 {
						var decoded struct {
							Sessions []activeSessionSummary `json:"sessions"`
						}
						if payload, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20)); readErr == nil && json.Unmarshal(payload, &decoded) == nil {
							hostReachable = true
							for _, item := range decoded.Sessions {
								cid := strings.TrimSpace(item.CanvasID)
								if cid == "" || !item.Busy || !isOwnedCanvas(cid) {
									continue
								}
								item.CanvasID = cid
								byCanvas[cid] = len(sessions)
								sessions = append(sessions, item)
							}
						}
					}
				}
			}
		}
		db := summaryReadDB
		if db == nil {
			db = svc.Database()
		}
		projectsFingerprint := ""
		if db != nil {
			seenApprovalIDs := map[string]bool{}
			approvalCounts := map[string]int{}
			recordPendingApproval := func(ap operations.ToolApprovalRecord) {
				pid := strings.TrimSpace(ap.ProposalID)
				if pid == "" || seenApprovalIDs[pid] {
					return
				}
				seenApprovalIDs[pid] = true
				approvals = append(approvals, ap)
				cid := strings.TrimSpace(ap.CanvasID)
				if cid == "" {
					return
				}
				approvalCounts[cid]++
				if idx, exists := byCanvas[cid]; exists {
					sessions[idx].PendingApprovalCount = approvalCounts[cid]
					sessions[idx].Phase = "approval"
					sessions[idx].Busy = true
				} else {
					byCanvas[cid] = len(sessions)
					sessions = append(sessions, activeSessionSummary{
						CanvasID:             cid,
						SessionID:            ap.SessionID,
						TurnID:               ap.TurnID,
						Busy:                 true,
						Phase:                "approval",
						PendingApprovalCount: approvalCounts[cid],
					})
				}
			}
			if list, err := operations.ListPendingToolApprovalsInTx(db, userID, "", ""); err == nil && len(list) > 0 {
				for _, ap := range list {
					cid := strings.TrimSpace(ap.CanvasID)
					if cid != "" && !isOwnedCanvas(cid) {
						continue
					}
					recordPendingApproval(ap)
				}
			}
			if orders, err := operations.ListPendingGenerationOrdersInTx(db, userID, ""); err == nil && len(orders) > 0 {
				for _, order := range orders {
					cid := strings.TrimSpace(order.CanvasID)
					if cid == "" {
						continue
					}
					liveRev, owned := lookupOwnedCanvas(cid)
					if !owned {
						continue
					}
					if order.CanvasRevision > 0 && liveRev > 0 && order.CanvasRevision != liveRev {
						continue
					}
					recordPendingApproval(operations.ProjectGenerationOrderAsToolApproval(order))
				}
			}
			if taskCounts, err := operations.ListActiveCanvasTaskCountsInTx(db, userID); err == nil && len(taskCounts) > 0 {
				for _, entry := range taskCounts {
					if entry.CanvasID == "" || entry.TotalCount <= 0 || !isOwnedCanvas(entry.CanvasID) {
						continue
					}
					activeTasks = append(activeTasks, entry)
				}
			}
			if fp, err := operations.CanvasProjectsFingerprintInTx(db, userID); err == nil {
				projectsFingerprint = fp
			}
			if convIDs, err := operations.ListConversationCanvasIDsInTx(db, userID); err == nil && len(convIDs) > 0 {
				conversationCanvasIDs = append(conversationCanvasIDs, convIDs...)
			}
		}
		ok(c, gin.H{
			"sessions":              sessions,
			"pendingApprovals":      approvals,
			"activeTasks":           activeTasks,
			"conversationCanvasIds": conversationCanvasIDs,
			"hostReachable":         hostReachable,
			"projectsFingerprint":   projectsFingerprint,
		})
	})

	r.GET("/assistant/history", func(c *gin.Context) {
		if !guard(c, false) {
			return
		}
		canvasID := strings.TrimSpace(c.Query("canvasId"))
		if _, allowed := requireOwnedCanvas(c, canvasID); !allowed {
			return
		}
		query := "/history?canvasId=" + url.QueryEscape(canvasID)
		if sessionID := strings.TrimSpace(c.Query("sessionId")); sessionID != "" {
			query += "&sessionId=" + url.QueryEscape(sessionID)
		}
		if requestID := strings.TrimSpace(c.Query("requestId")); requestID != "" {
			if !assistantRequestIDPattern.MatchString(requestID) {
				fail(c, http.StatusBadRequest, app.BadAuthRequest("requestId 无效"))
				return
			}
			query += "&requestId=" + url.QueryEscape(requestID)
		}
		hostJSON(c, http.MethodGet, query, nil)
	})

	r.POST("/assistant/compact", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		body, payload, valid := readAssistantBody(c, struct {
			CanvasID     string `json:"canvasId"`
			SessionID    string `json:"sessionId"`
			Instructions string `json:"instructions"`
		}{})
		if !valid {
			return
		}
		if _, allowed := requireOwnedCanvas(c, payload.CanvasID); !allowed {
			return
		}
		if strings.TrimSpace(payload.SessionID) != "" && !assistantSessionIDPattern.MatchString(strings.TrimSpace(payload.SessionID)) {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("sessionId 无效"))
			return
		}
		if utf8.RuneCountInString(payload.Instructions) > 4000 {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("压缩说明过长"))
			return
		}
		// 宿主单次模型流超时 180s，代理宽限到 210s（浏览器 240s），避免代理抢先超时误报宿主不可达。
		hostJSONWithTimeout(c, http.MethodPost, "/compact", body, 210*time.Second)
	})

	r.POST("/assistant/session-config", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		body, payload, valid := readAssistantBody(c, struct {
			CanvasID      string `json:"canvasId"`
			SessionID     string `json:"sessionId"`
			ThinkingLevel string `json:"thinkingLevel"`
		}{})
		if !valid {
			return
		}
		if _, allowed := requireOwnedCanvas(c, payload.CanvasID); !allowed {
			return
		}
		if strings.TrimSpace(payload.SessionID) != "" && !assistantSessionIDPattern.MatchString(strings.TrimSpace(payload.SessionID)) {
			fail(c, http.StatusBadRequest, app.BadAuthRequest("sessionId 无效"))
			return
		}
		switch strings.TrimSpace(payload.ThinkingLevel) {
		case "off", "minimal", "low", "medium", "high":
		default:
			fail(c, http.StatusBadRequest, app.BadAuthRequest("thinkingLevel 无效"))
			return
		}
		hostJSON(c, http.MethodPost, "/session-config", body)
	})

	registerAgentProxyTurnRoutes(r, svc, host, client, guard, hostJSON, requireOwnedCanvas, hostOpsURL, launchToken)
}

func assistantTurnHasProposals(turn map[string]any) bool {
	for _, key := range []string{"proposals", "scriptProposals"} {
		if items, ok := turn[key].([]any); ok && len(items) > 0 {
			return true
		}
	}
	return false
}
