package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"infinite-canvas/backend/internal/operations"
)

const (
	mcpDiscoverToolName       = "beeftv_discover"
	mcpDiscoverLegacyToolName = "beeftv.discover"
	mcpCallToolName           = "beeftv_call"
	mcpCallLegacyToolName     = "beeftv.call"
)

// mcpToolName 把内部操作 ID（如 canvas.get）转成所有 MCP 客户端与模型接口都接受的
// 下划线工具名（如 canvas_get），避免严格按 ^[a-zA-Z0-9_-]+$ 校验的客户端过滤掉工具。
func mcpToolName(id string) string {
	return strings.ReplaceAll(strings.TrimSpace(id), ".", "_")
}

// mcpToolAliasMiddleware 让 tools/call 兼容历史上按点号发起的工具调用
// （例如 canvas.get -> canvas_get、beeftv.discover -> beeftv_discover），
// 只在 tools/list 暴露下划线工具名，不增加重复工具定义占用上下文。
func mcpToolAliasMiddleware(aliases map[string]string) mcp.Middleware {
	return func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if method == "tools/call" && req != nil {
				if params, ok := req.GetParams().(*mcp.CallToolParamsRaw); ok && params != nil {
					if canonical, found := aliases[params.Name]; found {
						params.Name = canonical
					}
				}
			}
			return next(ctx, method, req)
		}
	}
}

// registerUnifiedMCPGateway 把未直接常驻展开的工作区操作与全部底层业务接口收敛到
// beeftv_discover（按 7 个能力标签发现）与 beeftv_call（统一执行）两个工具中，
// 让外部 MCP 客户端常驻工具总数保持在 ~17 个、不破坏 Prompt Cache，同时覆盖 100% 功能。
func registerUnifiedMCPGateway(
	server *mcp.Server,
	c *client,
	deferredOps []opDescriptor,
	allCallableOps []opDescriptor,
	business []businessTool,
	readOnly bool,
	aliases map[string]string,
) int {
	opByID := map[string]opDescriptor{}
	opByToolName := map[string]opDescriptor{}
	for _, op := range allCallableOps {
		if readOnly && !op.ReadOnly {
			continue
		}
		opByID[op.ID] = op
		opByToolName[mcpToolName(op.ID)] = op
	}
	deferredByID := map[string]opDescriptor{}
	for _, op := range deferredOps {
		if readOnly && !op.ReadOnly {
			continue
		}
		deferredByID[op.ID] = op
	}
	bizByID := map[string]businessTool{}
	bizByToolName := map[string]businessTool{}
	for _, tool := range business {
		if readOnly && !tool.ReadOnly {
			continue
		}
		bizByID[tool.ID] = tool
		bizByToolName[mcpToolName(tool.ID)] = tool
	}
	if len(deferredByID) == 0 && len(bizByID) == 0 {
		return 0
	}
	if aliases != nil {
		aliases[mcpDiscoverLegacyToolName] = mcpDiscoverToolName
		aliases[mcpCallLegacyToolName] = mcpCallToolName
	}

	discoverSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"category": map[string]any{
				"type":        "string",
				"enum":        []string{"canvas", "storyboard", "generate", "media", "timeline", "library", "workspace"},
				"description": "按 BeefTV 7 个能力命名空间查看全部工具及其完整参数结构；不传参数且不传 query 时只返回 7 个分类总览",
			},
			"query": map[string]any{
				"type":        "string",
				"description": "按工具 ID、说明、路径或中文关键词筛选（如 extract_frames、timeline、style、folder、upscale）",
			},
			"readOnly": map[string]any{
				"type":        "boolean",
				"description": "true 只列只读工具，false 只列写工具；不填列全部",
			},
		},
		"additionalProperties": false,
	}
	discoverDesc := "按 7 个能力命名空间（canvas/storyboard/generate/media/timeline/library/workspace）或关键词发现 BeefTV 扩展操作与底层业务接口（抽帧、音画分离、审片、时间线剪辑导出、角色/风格/素材库、画布工作流、技能与插件等）。不传参先看分类目录，传 category 或 query 取完整参数后用 beeftv_call 调用。"
	server.AddTool(&mcp.Tool{
		Name:        mcpDiscoverToolName,
		Description: discoverDesc,
		InputSchema: discoverSchema,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		var filter struct {
			Category string `json:"category"`
			Query    string `json:"query"`
			ReadOnly *bool  `json:"readOnly"`
		}
		if request != nil && request.Params != nil && request.Params.Arguments != nil {
			if raw, err := json.Marshal(request.Params.Arguments); err == nil {
				_ = json.Unmarshal(raw, &filter)
			}
		}
		cat := strings.ToLower(strings.TrimSpace(filter.Category))
		q := strings.ToLower(strings.TrimSpace(filter.Query))

		// 无筛选参数时返回极精简的 7 个能力命名空间目录，避免一次倒出上百个接口定义撑爆上下文。
		if cat == "" && q == "" && filter.ReadOnly == nil {
			payload := buildDiscoverSummary(deferredByID, bizByID)
			encoded, err := json.Marshal(payload)
			if err != nil {
				return toolError(err), nil
			}
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(encoded)}}}, nil
		}

		nsSearch := map[string]string{}
		for _, ns := range operations.DefaultNamespaces() {
			nsSearch[ns.Name] = strings.ToLower(ns.Name + " " + strings.Join(ns.Aliases, " "))
		}

		results := make([]map[string]any, 0, 16)
		opIDs := make([]string, 0, len(deferredByID))
		for id := range deferredByID {
			opIDs = append(opIDs, id)
		}
		sort.Strings(opIDs)
		for _, id := range opIDs {
			op := deferredByID[id]
			opCat := normalizedOpCategory(op)
			if cat != "" && opCat != cat {
				continue
			}
			if filter.ReadOnly != nil && op.ReadOnly != *filter.ReadOnly {
				continue
			}
			if q != "" && !strings.Contains(strings.ToLower(opCat+" "+nsSearch[opCat]+" "+op.ID+" "+mcpToolName(op.ID)+" "+op.Summary), q) {
				continue
			}
			var params any
			if len(op.Params) > 0 {
				_ = json.Unmarshal(op.Params, &params)
			}
			results = append(results, map[string]any{
				"id":                op.ID,
				"kind":              "op",
				"category":          opCat,
				"summary":           op.Summary,
				"readOnly":          op.ReadOnly,
				"submitsGeneration": op.SubmitsGeneration,
				"params":            params,
			})
		}

		bizIDs := make([]string, 0, len(bizByID))
		for id := range bizByID {
			bizIDs = append(bizIDs, id)
		}
		sort.Strings(bizIDs)
		for _, id := range bizIDs {
			tool := bizByID[id]
			toolCat := normalizedBusinessCategory(tool)
			if cat != "" && toolCat != cat {
				continue
			}
			if filter.ReadOnly != nil && tool.ReadOnly != *filter.ReadOnly {
				continue
			}
			if q != "" && !strings.Contains(strings.ToLower(toolCat+" "+nsSearch[toolCat]+" "+tool.ID+" "+mcpToolName(tool.ID)+" "+tool.Summary+" "+tool.Path), q) {
				continue
			}
			results = append(results, map[string]any{
				"id":                tool.ID,
				"kind":              "business",
				"category":          toolCat,
				"summary":           tool.Summary,
				"method":            tool.Method,
				"path":              tool.Path,
				"readOnly":          tool.ReadOnly,
				"submitsGeneration": tool.SubmitsGeneration,
				"params":            tool.Params,
			})
		}
		encoded, err := json.Marshal(map[string]any{
			"mode":     "details",
			"category": cat,
			"query":    q,
			"count":    len(results),
			"tools":    results,
		})
		if err != nil {
			return toolError(err), nil
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(encoded)}}}, nil
	})

	callSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"tool": map[string]any{"type": "string", "description": "beeftv_discover 返回的工具 ID（工作区操作如 canvas.video.extract_frames 或 canvas_video_extract_frames，底层接口如 business_get_projects）"},
			"args": map[string]any{"type": "object", "additionalProperties": true, "description": "调用工作区操作（kind=op）时的参数对象"},
			"path": map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}, "description": "调用底层接口（kind=business）时的路径参数，如 {\"id\": \"...\"}"},
			"query": map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}, "description": "调用底层接口时的查询参数"},
			"body": map[string]any{"description": "调用底层接口时的 JSON 请求体"},
			"filePath": map[string]any{"type": "string", "description": "底层上传接口要读的本机文件路径"},
			"file": map[string]any{
				"type":        "object",
				"description": "底层上传接口的 base64 文件内容（与 filePath 二选一）",
				"properties": map[string]any{
					"name":     map[string]any{"type": "string"},
					"mimeType": map[string]any{"type": "string"},
					"data":     map[string]any{"type": "string"},
				},
				"required": []string{"name", "data"},
			},
			"operationId": map[string]any{"type": "string", "description": "写操作必填的稳定幂等键（8–128 位字母、数字或 :_-），重试同一操作时复用同一个值"},
		},
		"required":             []string{"tool"},
		"additionalProperties": false,
	}
	callDesc := "调用 beeftv_discover 查到的 BeefTV 工作区操作（传 args）或底层业务接口（传 path/query/body）。写操作必须提供稳定 operationId。"
	if readOnly {
		callDesc = "调用 beeftv_discover 查到的只读 BeefTV 操作或只读底层接口。"
	}
	server.AddTool(&mcp.Tool{
		Name:        mcpCallToolName,
		Description: callDesc,
		InputSchema: callSchema,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: readOnly},
	}, func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if request == nil || request.Params == nil {
			return toolError(fmt.Errorf("missing tool arguments")), nil
		}
		raw, err := json.Marshal(request.Params.Arguments)
		if err != nil {
			return toolError(err), nil
		}
		var payload struct {
			Tool        string         `json:"tool"`
			Args        map[string]any `json:"args"`
			OperationID string         `json:"operationId"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return toolError(err), nil
		}
		toolID := strings.TrimSpace(payload.Tool)
		op, opFound := opByID[toolID]
		if !opFound {
			op, opFound = opByToolName[toolID]
		}
		if opFound {
			args := map[string]any{}
			for k, v := range payload.Args {
				args[k] = v
			}
			reqID := strings.TrimSpace(payload.OperationID)
			if reqID == "" {
				if v, ok := args["operationId"].(string); ok {
					reqID = strings.TrimSpace(v)
				}
			}
			if op.ReadOnly {
				reqID = ""
			} else if reqID == "" {
				return toolError(&cliError{code: exitBadRequest, reason: "missing_operation_id", msg: "写操作必须在参数里提供 operationId，并在重试时复用同一个值"}), nil
			}
			delete(args, "operationId")
			delete(args, "opId")
			encodedArgs, err := json.Marshal(args)
			if err != nil {
				return toolError(&cliError{code: exitInternal, reason: "encode_failed", msg: err.Error()}), nil
			}
			result, err := c.callOpCtx(ctx, op.ID, reqID, encodedArgs)
			if err != nil {
				return toolError(err), nil
			}
			return &mcp.CallToolResult{Content: opToolContent(result)}, nil
		}
		bTool, bizFound := bizByID[toolID]
		if !bizFound {
			bTool, bizFound = bizByToolName[toolID]
		}
		if bizFound {
			var bArgs businessArgs
			if err := json.Unmarshal(raw, &bArgs); err != nil {
				return toolError(err), nil
			}
			if err := requireBusinessOperationID(bTool, bArgs); err != nil {
				return toolError(err), nil
			}
			data, err := c.callBusiness(ctx, bTool, bArgs)
			if err != nil {
				return toolError(err), nil
			}
			return &mcp.CallToolResult{Content: businessToolContent(data)}, nil
		}
		return toolError(&cliError{
			code:   exitNotFound,
			reason: "unknown_tool",
			msg:    "没有这个工具或当前连接权限不允许，请先用 beeftv_discover 查找：" + toolID,
		}), nil
	})
	return 2
}

func buildDiscoverSummary(deferredByID map[string]opDescriptor, bizByID map[string]businessTool) map[string]any {
	opGroups := map[string][]string{}
	for id, op := range deferredByID {
		cat := normalizedOpCategory(op)
		opGroups[cat] = append(opGroups[cat], id)
	}
	bizGroups := map[string][]string{}
	for id, tool := range bizByID {
		cat := normalizedBusinessCategory(tool)
		bizGroups[cat] = append(bizGroups[cat], id)
	}
	nsList := operations.DefaultNamespaces()
	out := make([]map[string]any, 0, len(nsList))
	for _, ns := range nsList {
		ops := opGroups[ns.Name]
		sort.Strings(ops)
		biz := bizGroups[ns.Name]
		sort.Strings(biz)
		sampleBiz := biz
		if len(sampleBiz) > 6 {
			sampleBiz = sampleBiz[:6]
		}
		out = append(out, map[string]any{
			"name":                ns.Name,
			"aliases":             ns.Aliases,
			"description":         ns.Description,
			"instructions":        ns.Instructions,
			"opCount":             len(ops),
			"businessCount":       len(biz),
			"ops":                 ops,
			"sampleBusinessTools": sampleBiz,
		})
	}
	return map[string]any{
		"mode":       "summary",
		"hint":       "传 category（如 media/timeline/library/workspace）或 query 获取完整参数结构，再用 beeftv_call 执行。",
		"namespaces": out,
	}
}

func normalizedOpCategory(op opDescriptor) string {
	if c := strings.ToLower(strings.TrimSpace(op.Category)); c != "" {
		return c
	}
	return operations.CategoryForOp(op.ID)
}

func normalizedBusinessCategory(tool businessTool) string {
	if c := strings.ToLower(strings.TrimSpace(tool.Category)); c != "" {
		return c
	}
	return operations.CategoryForBusinessPath(tool.Path)
}
