package operations

import (
	"encoding/json"
	"infinite-canvas/backend/internal/canvas"
	"strings"
)

func canvasNodesCreateSchema() json.RawMessage {
	return json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"expectedRevision":{"type":"integer"},"nodes":{"type":"array","items":{"type":"object","properties":{"title":{"type":"string"},"type":{"type":"string"},"content":{"type":"string","description":"文本节点正文，或媒体节点初始提示词草稿"},"prompt":{"type":"string","description":"初始提示词草稿别名"}},"required":["title","type"]}}},"required":["canvasId","nodes","expectedRevision"]}`)
}

func opCanvasNodesCreate(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string `json:"canvasId"`
		ExpectedRevision int64  `json:"expectedRevision"`
		Nodes            []struct {
			Title   string `json:"title"`
			Type    string `json:"type"`
			Content string `json:"content"`
			Prompt  string `json:"prompt"`
			// Plugin tools pass their node data here; it stays out of the
			// model-facing schema so the assistant's tool definitions do not grow.
			PluginData map[string]any `json:"pluginData"`
		} `json:"nodes"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" {
		return nil, InvalidArg("invalid_params", "canvasId 必填")
	}
	if len(args.Nodes) == 0 {
		return nil, InvalidArg("invalid_batch", "nodes 至少需要 1 项")
	}
	drafts := make([]canvas.NodeDraft, 0, len(args.Nodes))
	for _, node := range args.Nodes {
		hasContent := strings.TrimSpace(node.Content) != ""
		hasPrompt := strings.TrimSpace(node.Prompt) != ""
		if hasContent && hasPrompt && strings.TrimSpace(node.Content) != strings.TrimSpace(node.Prompt) {
			return nil, InvalidArg("conflicting_patch_fields", "content 与 prompt 不能同时传入不同内容")
		}
		initialText := node.Content
		if strings.TrimSpace(initialText) == "" {
			initialText = node.Prompt
		}
		drafts = append(drafts, canvas.NodeDraft{Title: node.Title, Type: node.Type, Prompt: initialText, PluginData: node.PluginData})
	}
	_, createdNodes, err := ctx.Domain.CreateUserCanvasNodes(ctx.UserID, args.CanvasID, drafts, args.ExpectedRevision)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return canvasWriteResult(ctx, args.CanvasID, func(doc map[string]any) map[string]any {
		created := make([]map[string]any, 0, len(createdNodes))
		for _, node := range createdNodes {
			created = append(created, map[string]any{"id": node.ID, "title": node.Title, "type": node.Type})
		}
		return map[string]any{"canvasId": args.CanvasID, "created": created}
	})
}
