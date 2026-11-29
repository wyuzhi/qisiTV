package handler

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/gin-gonic/gin"
	"infinite-canvas/backend/internal/operations"
)

// BusinessCatalog describes only mounted business handlers. It never grants
// desktop trust or accepts a model-supplied URL or header map.
type BusinessTool struct {
	ID                string         `json:"id"`
	Category          string         `json:"category,omitempty"`
	Summary           string         `json:"summary"`
	Method            string         `json:"method"`
	Path              string         `json:"path"`
	ReadOnly          bool           `json:"readOnly"`
	SubmitsGeneration bool           `json:"submitsGeneration"`
	Cost              string         `json:"cost,omitempty"`
	Params            map[string]any `json:"params"`
}
type BusinessCatalog struct{ Tools []BusinessTool }
type externalBusinessKey struct{}
type externalBusinessPrincipal struct{ ReadOnly bool }

func IsLocalBusinessRequest(r *http.Request) bool { return isLoopbackRequest(r) }

func WithExternalBusinessPrincipal(r *http.Request, readOnly bool) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), externalBusinessKey{}, externalBusinessPrincipal{ReadOnly: readOnly}))
}
func externalBusiness(c *gin.Context) (externalBusinessPrincipal, bool) {
	p, ok := c.Request.Context().Value(externalBusinessKey{}).(externalBusinessPrincipal)
	return p, ok
}

func businessRouteAllowed(method, p string) bool {
	if method == http.MethodHead {
		return false
	}
	if p == "/resources/:id/media-ticket" || p == "/resources/:id/asset" || strings.HasPrefix(p, "/resources/:id/asset/") {
		return false
	}
	// Public market reads & local installs/forks are ordinary workspace capabilities.
	// Publishing grants, private drafts and the two confirmation actions remain on the desktop UI path.
	if p == "/skills/market" || strings.HasPrefix(p, "/skills/market/") {
		if method == http.MethodPost && (p == "/skills/market/install" || p == "/skills/market/fork") {
			return true
		}
		if method != http.MethodGet {
			return false
		}
		switch p {
		case "/skills/market/search", "/skills/market/public", "/skills/market/catalog", "/skills/market/releases/:skillId/:releaseId", "/skills/market/versions/:skillId":
			return true
		default:
			return false
		}
	}
	for _, prefix := range []string{"/assets", "/asset-folders", "/resources", "/canvas-projects", "/canvas-folders", "/canvas-workflows", "/canvas-workflow-runs", "/canvas-workflow-operations", "/projects", "/project-folders", "/voice-profiles", "/style-profiles", "/tasks", "/timeline", "/depth-captures", "/creation-runs", "/creation-conversations", "/skills", "/plugins", "/settings/prompt-templates"} {
		if p == prefix || strings.HasPrefix(p, prefix+"/") {
			return true
		}
	}
	if method == http.MethodGet && (p == "/media-upscale/capabilities" || p == "/video-subtitle-erase/capabilities") {
		return true
	}
	return p == "/workspace/model-config" || p == "/workspace/model-config/capability" || p == "/workspace/bootstrap" || p == "/ai/models" || p == "/ai/request-urls"
}

func businessToolCategory(p string) string {
	return operations.CategoryForBusinessPath(p)
}

func NewBusinessCatalog(routes gin.RoutesInfo) *BusinessCatalog {
	c := &BusinessCatalog{}
	for _, route := range routes {
		p := strings.TrimPrefix(route.Path, "/api")
		if !strings.HasPrefix(route.Path, "/api/") || !businessRouteAllowed(route.Method, p) {
			continue
		}
		readOnly := route.Method == http.MethodGet || p == "/timeline/render-plan"
		properties := map[string]any{"path": map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}}, "query": map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}}, "body": map[string]any{"type": "object", "additionalProperties": true}}
		pathProperties := map[string]any{}
		required := []string{}
		for _, part := range strings.Split(p, "/") {
			if strings.HasPrefix(part, ":") {
				n := strings.TrimPrefix(part, ":")
				pathProperties[n] = map[string]any{"type": "string", "minLength": 1}
				required = append(required, n)
			}
		}
		properties["path"] = map[string]any{"type": "object", "properties": pathProperties, "required": required, "additionalProperties": false}
		if p == "/resources" && route.Method == http.MethodPost || p == "/skills/install" || p == "/plugins" && route.Method == http.MethodPost {
			properties["file"] = map[string]any{"type": "object", "properties": map[string]any{"name": map[string]any{"type": "string"}, "mimeType": map[string]any{"type": "string"}, "data": map[string]any{"type": "string", "description": "Base64 file bytes"}}, "required": []string{"name", "data"}, "additionalProperties": false}
		}
		id := "business_" + strings.ToLower(route.Method) + "_" + strings.NewReplacer("/", "_", ":", "", "-", "_").Replace(strings.TrimPrefix(p, "/"))
		c.Tools = append(c.Tools, BusinessTool{ID: id, Category: businessToolCategory(p), Summary: route.Method + " " + p, Method: route.Method, Path: p, ReadOnly: readOnly, Params: map[string]any{"type": "object", "properties": properties, "additionalProperties": false}})
	}
	sort.Slice(c.Tools, func(i, j int) bool { return c.Tools[i].ID < c.Tools[j].ID })
	enrichBusinessSchemas(c)
	for i := range c.Tools {
		t := &c.Tools[i]
		if t.Method == "POST" && (t.Path == "/tasks" || t.Path == "/tasks/:id/retry" || t.Path == "/creation-runs/:id/execute" ||
			t.Path == "/canvas-workflows/:id/runs" || t.Path == "/canvas-workflow-runs/:id/retry" || t.Path == "/canvas-workflow-runs/:id/select-image") {
			t.SubmitsGeneration = true
			t.Cost = "selected-channel"
			t.Summary += "；提交生成，按所选渠道计费，由外部调用方审批"
		}
	}
	return c
}

// IsPaidExternalSubmission reports whether a Business Catalog route triggers a paid
// generation or cloud transcription outside canvas.generation.submit pricing.
func (t BusinessTool) IsPaidExternalSubmission() bool {
	return t.SubmitsGeneration || (t.Method == http.MethodPost && t.Path == "/timeline/transcriptions")
}

func (c *BusinessCatalog) Match(method, p string) (BusinessTool, bool) {
	if method == http.MethodGet && p == "/api/business/tools" {
		return BusinessTool{ReadOnly: true}, true
	}
	p = strings.TrimPrefix(p, "/api")
	for _, tool := range c.Tools {
		if method != tool.Method {
			continue
		}
		a, b := strings.Split(tool.Path, "/"), strings.Split(p, "/")
		if len(a) != len(b) {
			continue
		}
		match := true
		for i := 1; i < len(a); i++ {
			if b[i] == "" || b[i] == "." || b[i] == ".." || strings.ContainsAny(b[i], "\\%") || !strings.HasPrefix(a[i], ":") && a[i] != b[i] {
				match = false
				break
			}
		}
		if match {
			return tool, true
		}
	}
	return BusinessTool{}, false
}

// AssistantBlockPolicy is the single audited classification of catalog routes
// that the built-in assistant cannot invoke directly through business.call
// (paid submission/approval routes, canvas mutations that bypass turn
// snapshots/undo, and infinite SSE event streams).
func (t BusinessTool) AssistantBlockPolicy() (kind, reason, msg string, blocked bool) {
	if t.SubmitsGeneration {
		return "permission", "generation_approval_required",
			"内置助手不能通过 business.call 直接提交计费生成任务；请使用 canvas.generation.propose 让用户确认", true
	}
	if t.Method == http.MethodPost && t.Path == "/timeline/transcriptions" {
		return "permission", "generation_approval_required",
			"时间线转写可能调用计费云端模型，内置助手不能直接通过 business.call 提交", true
	}
	if t.Method == http.MethodPost && (t.Path == "/creation-runs/:id/submissions/approve" || t.Path == "/creation-runs/:id/proposal-approve") {
		return "permission", "generation_approval_required",
			"付费方案审批必须由用户在界面确认，内置助手不能通过 business.call 代审批", true
	}
	if t.Method != http.MethodGet && (t.Path == "/canvas-projects" || strings.HasPrefix(t.Path, "/canvas-projects/") || t.Path == "/creation-runs/:id/canvas" || t.Path == "/creation-runs/:id/canvas-commit") {
		return "permission", "use_canvas_operation",
			"新建、修改或删除画布请使用专用的 canvas.create / canvas.* 工具，以保留回合快照、版本校验与撤销记录", true
	}
	if t.Method != http.MethodGet && t.Path == "/workspace/model-config" {
		return "permission", "use_ecosystem_operation",
			"修改模型渠道配置请使用专用的 workspace.channel.upsert 工具（需用户单次确认），内置助手不能通过 business.call 绕过确认直接覆盖整份配置", true
	}
	if t.Method != http.MethodGet && (t.Path == "/plugins" || strings.HasPrefix(t.Path, "/plugins/")) {
		return "permission", "use_ecosystem_operation",
			"安装或修改插件请使用专用的 plugin.install / plugin.protocol.install 工具（需用户单次确认），内置助手不能通过 business.call 绕过确认", true
	}
	if t.Method != http.MethodGet && (t.Path == "/skills" || strings.HasPrefix(t.Path, "/skills/")) {
		return "permission", "use_ecosystem_operation",
			"新增、修改或安装技能请使用专用的 skill.draft / skill.market.install / skill.github.install 工具，内置助手不能通过 business.call 绕过确认", true
	}
	if t.Method == http.MethodGet && (t.Path == "/canvas-projects/:id/events" || t.Path == "/tasks/:id/text-events") {
		return "invalid", "streaming_route_unsupported",
			"事件流接口不支持通过一次性 business.call 调用", true
	}
	return "", "", "", false
}

func RegisterBusinessDiscovery(api *gin.RouterGroup, catalog *BusinessCatalog, owners ownerCredentialDirs) {
	api.GET("/business/tools", func(c *gin.Context) {
		principal, authorized := externalBusiness(c)
		if !authorized {
			if c.GetHeader("X-Beeftv-Client") != "" || !requireOwner(c, owners) {
				return
			}
		}
		okResponse := gin.H{"tools": catalog.Tools, "readOnly": principal.ReadOnly, "authentication": "registered-client", "approval": "external-client"}
		ok(c, okResponse)
	})
}
