package operations

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"infinite-canvas/backend/internal/websearch"
)

// WebSearchHost supplies workspace web search, public doc fetching, and
// encrypted web-search settings storage.
type WebSearchHost interface {
	PublicConfig() (websearch.PublicConfig, error)
	Save(input websearch.UpdateInput) (websearch.PublicConfig, error)
	Search(ctx context.Context, req websearch.SearchRequest) (websearch.SearchResult, error)
	Fetch(ctx context.Context, req websearch.FetchRequest) (websearch.FetchResult, error)
	Test(ctx context.Context, input websearch.TestInput) (websearch.TestResult, error)
}

type webSearchConfigureArgs struct {
	Mode        string `json:"mode,omitempty"`
	Provider    string `json:"provider,omitempty"`
	BaseURL     string `json:"baseUrl,omitempty"`
	APIKey      string `json:"apiKey,omitempty"`
	ClearAPIKey bool   `json:"clearApiKey,omitempty"`
	Test        bool   `json:"test,omitempty"`
}

func mapWebSearchError(err error) error {
	if err == nil {
		return nil
	}
	if wsErr := websearch.AsError(err); wsErr != nil {
		code := CodeInternal
		switch wsErr.Status {
		case http.StatusBadRequest, http.StatusUnsupportedMediaType:
			code = CodeInvalidArgument
		case http.StatusForbidden:
			code = CodePermissionDenied
		case http.StatusPreconditionFailed:
			code = CodePreconditionFailed
		case http.StatusNotFound:
			code = CodeNotFound
		case http.StatusTooManyRequests:
			code = CodeConflict
		}
		return newError(code, wsErr.Reason, wsErr.Message, nil)
	}
	return mapDomainError(err)
}

func registerWebSearchOps(r *Registry) {
	r.Register(Op{
		ID:              "web.search",
		Category:        "workspace",
		Summary:         "联网搜索公开网页与文档",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"query": {"type": "string", "description": "搜索关键词"},
				"count": {"type": "integer", "minimum": 1, "maximum": 20, "description": "条数，默认8"},
				"needContent": {"type": "boolean", "description": "是否附正文摘要"}
			},
			"required": ["query"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.WebSearch == nil {
				return nil, Unsupported("web_search_unavailable", "当前工作区未启用联网搜索服务")
			}
			var args websearch.SearchRequest
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			res, err := ctx.WebSearch.Search(ctx.Context, args)
			if err != nil {
				return nil, mapWebSearchError(err)
			}
			return res, nil
		},
	})

	r.Register(Op{
		ID:              "web.fetch",
		Category:        "workspace",
		Summary:         "读取公开网页或API文档正文（零配置可用）",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"url": {"type": "string", "description": "公开http/https链接"},
				"offset": {"type": "integer", "minimum": 0, "description": "分页字符偏移"},
				"maxChars": {"type": "integer", "minimum": 500, "maximum": 32000, "description": "单页上限，默认16000"}
			},
			"required": ["url"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.WebSearch == nil {
				return nil, Unsupported("web_fetch_unavailable", "当前工作区未启用网页读取服务")
			}
			var args websearch.FetchRequest
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			res, err := ctx.WebSearch.Fetch(ctx.Context, args)
			if err != nil {
				return nil, mapWebSearchError(err)
			}
			return res, nil
		},
	})

	r.Register(Op{
		ID:              "workspace.web_search.configure",
		Category:        "workspace",
		Summary:         "配置工作区联网搜索模式、服务商、接口地址与 API Key（加密保存且升级保留，内置助手调用前需用户确认）",
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"mode": {"type": "string", "enum": ["auto", "custom", "off"], "description": "auto=官方算力优先，custom=仅用自定义搜索，off=关闭"},
				"provider": {"type": "string", "enum": ["deepseek", "tavily", "exa", "custom"], "description": "自定义搜索服务类型，默认 deepseek"},
				"baseUrl": {"type": "string", "description": "接口地址；deepseek 留空默认 https://api.deepseek.com/v1"},
				"apiKey": {"type": "string", "description": "搜索 API Key（留空保留已保存密钥；绝不回显明文）"},
				"clearApiKey": {"type": "boolean", "description": "是否清除已保存的搜索 API Key"},
				"test": {"type": "boolean", "description": "保存后是否立即发起一次连通性测试"}
			},
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.WebSearch == nil {
				return nil, Unsupported("web_search_unavailable", "当前工作区未启用联网搜索配置")
			}
			var args webSearchConfigureArgs
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			if err := requireAndConsumeEcosystemApproval(ctx, "workspace.web_search.configure", raw); err != nil {
				return nil, err
			}
			input := websearch.UpdateInput{ClearAPIKey: args.ClearAPIKey}
			if strings.TrimSpace(args.Mode) != "" {
				m := strings.TrimSpace(args.Mode)
				input.Mode = &m
			}
			if strings.TrimSpace(args.Provider) != "" {
				p := strings.TrimSpace(args.Provider)
				input.Provider = &p
			}
			if args.BaseURL != "" || strings.EqualFold(strings.TrimSpace(args.Provider), "custom") {
				u := strings.TrimSpace(args.BaseURL)
				input.BaseURL = &u
			}
			if strings.TrimSpace(args.APIKey) != "" {
				k := strings.TrimSpace(args.APIKey)
				input.APIKey = &k
			}
			pub, err := ctx.WebSearch.Save(input)
			if err != nil {
				return nil, InvalidArg("web_search_save_failed", err.Error())
			}
			out := map[string]any{"config": pub}
			if args.Test {
				testIn := websearch.TestInput{}
				if strings.TrimSpace(args.Provider) != "" || strings.TrimSpace(args.BaseURL) != "" || strings.TrimSpace(args.APIKey) != "" {
					customMode := string(websearch.ModeCustom)
					testIn.Mode = &customMode
				}
				testRes, testErr := ctx.WebSearch.Test(ctx.Context, testIn)
				if testErr != nil {
					opErr := AsError(mapWebSearchError(testErr))
					out["test"] = map[string]any{"ok": false, "reason": opErr.Reason, "message": opErr.Message}
				} else {
					out["test"] = testRes
				}
			}
			return out, nil
		},
	})
}
