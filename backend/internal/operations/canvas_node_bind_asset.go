package operations

import (
	"encoding/json"
	"strings"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/protocol"
)

func registerCanvasNodeBindAsset(r *Registry) {
	r.Register(Op{AssistantCanvas: true, ID: "canvas.node.bind_asset", Summary: "把素材库或本会话已验证的外部素材绑定到同类型节点", Scope: ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{"canvasId":{"type":"string"},"nodeId":{"type":"string"},"assetId":{"type":"string"},"resourceId":{"type":"string"},"externalAssetId":{"type":"string"},"expectedRevision":{"type":"integer","minimum":0}},"required":["canvasId","nodeId","expectedRevision"]}`), Handler: opCanvasNodeBindAsset})
}

func opCanvasNodeBindAsset(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string `json:"canvasId"`
		NodeID           string `json:"nodeId"`
		AssetID          string `json:"assetId"`
		ResourceID       string `json:"resourceId"`
		ExternalAssetID  string `json:"externalAssetId"`
		ExpectedRevision *int64 `json:"expectedRevision"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	assetID := strings.TrimSpace(args.AssetID)
	externalAssetID := strings.TrimSpace(args.ExternalAssetID)
	if strings.TrimSpace(args.CanvasID) == "" || strings.TrimSpace(args.NodeID) == "" || args.ExpectedRevision == nil || *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "画布、节点和当前版本必填")
	}
	if (assetID == "" && externalAssetID == "") || (assetID != "" && externalAssetID != "") {
		return nil, InvalidArg("invalid_params", "assetId 与 externalAssetId 必须二选一")
	}
	if externalAssetID != "" {
		if strings.TrimSpace(args.ResourceID) != "" {
			return nil, InvalidArg("invalid_params", "绑定外部素材时不能同时指定 resourceId")
		}
		return bindExternalAssetToNode(ctx, args.CanvasID, args.NodeID, externalAssetID, *args.ExpectedRevision)
	}
	asset, err := ctx.Domain.OwnedAsset(ctx.UserID, assetID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if asset == nil {
		return nil, NotFound("asset_not_found", "素材不存在")
	}
	if asset.Kind == "entity" {
		if strings.TrimSpace(args.ResourceID) != "" {
			return nil, InvalidArg("invalid_params", "绑定主体卡时不能指定 resourceId")
		}
		return bindEntityAssetToNode(ctx, args.CanvasID, args.NodeID, asset, *args.ExpectedRevision)
	}
	ids, err := ReferencedMediaResourceIDs(json.RawMessage(asset.PayloadJSON))
	if err != nil {
		return nil, InvalidArg("invalid_asset", "素材资源记录无效")
	}
	if args.ResourceID == "" {
		if len(ids) != 1 {
			return nil, InvalidArg("ambiguous_asset_resource", "素材没有唯一资源，请选择该素材中的 resourceId")
		}
		args.ResourceID = ids[0]
	}
	linked := false
	for _, id := range ids {
		if id == args.ResourceID {
			linked = true
		}
	}
	if !linked {
		return nil, InvalidArg("asset_resource_mismatch", "资源不属于指定素材")
	}
	resource, err := ctx.Domain.OwnedReadyResource(ctx.UserID, args.ResourceID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if resource == nil {
		return nil, NotFound("resource_not_found", "素材资源不存在")
	}
	kind := asset.Kind
	if kind != "image" && kind != "video" && kind != "audio" {
		return nil, InvalidArg("unsupported_asset_kind", "只能绑定图片、视频或音频素材")
	}
	if !strings.HasPrefix(strings.ToLower(resource.MimeType), kind+"/") {
		return nil, InvalidArg("asset_resource_kind_mismatch", "素材类型与资源类型不一致")
	}
	canvasRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(canvasRaw, &doc); err != nil {
		return nil, AsError(err)
	}
	if revision := canvasRevision(doc); revision != *args.ExpectedRevision {
		return nil, Conflict("revision_conflict", "画布已变化，请重新读取", map[string]any{"currentRevision": revision})
	}
	node := findDocNode(doc, args.NodeID)
	if node == nil {
		return nil, NotFound("node_not_found", "节点不属于指定画布")
	}
	if node["type"] != kind {
		return nil, InvalidArg("node_kind_mismatch", "素材与参考节点类型不一致")
	}
	metadata, _ := node["metadata"].(map[string]any)
	if metadata == nil {
		metadata = map[string]any{}
		node["metadata"] = metadata
	}
	if taskID, _ := metadata["taskId"].(string); taskID != "" {
		return nil, PreconditionFailed("node_has_task", "请使用独立参考节点，不覆盖已有任务节点", nil)
	}
	metadata["assetId"] = asset.ID
	metadata["storageKey"] = "resource:" + resource.ID
	metadata["content"] = "/api/resources/" + resource.ID + "/file"
	metadata["nodeRole"] = "result"
	metadata["resultOrigin"] = "library"
	metadata["status"] = "success"
	metadata["mimeType"] = resource.MimeType
	metadata["bytes"] = resource.Size
	for _, key := range []string{"width", "height", "naturalWidth", "naturalHeight", "durationMs", "providerAsset"} {
		delete(metadata, key)
	}
	if resource.Width > 0 {
		metadata["width"] = resource.Width
		metadata["naturalWidth"] = resource.Width
	}
	if resource.Height > 0 {
		metadata["height"] = resource.Height
		metadata["naturalHeight"] = resource.Height
	}
	if resource.DurationMs > 0 {
		metadata["durationMs"] = resource.DurationMs
	}
	delete(metadata, "previewContent")
	delete(metadata, "fileUpload")
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{"canvasId": args.CanvasID, "nodeId": args.NodeID, "assetId": asset.ID, "resourceId": resource.ID, "node": node, "revision": summary.Revision, "referenceBound": true}, nil
}

func bindExternalAssetToNode(ctx *Context, canvasID, nodeID, externalAssetID string, expectedRevision int64) (any, error) {
	resolver := externalAssetResolverFromContext(ctx)
	if resolver == nil {
		return nil, PermissionDenied("external_asset_not_authorized", "这个外部素材未在本次对话中验证，请先由用户在界面 @ 引用后再绑定")
	}
	ext, ok := resolver.ExternalAsset(externalAssetID)
	if !ok || protocol.CustomMediaURIScheme(ext.ProviderAsset.URI) == "" {
		return nil, PermissionDenied("external_asset_not_authorized", "这个外部素材未在本次对话中验证或标识无效，请由用户在界面重新 @ 引用后再绑定")
	}
	kind := strings.ToLower(strings.TrimSpace(ext.Kind))
	if kind != "image" && kind != "video" && kind != "audio" {
		return nil, InvalidArg("unsupported_asset_kind", "只能绑定图片、视频或音频外部素材")
	}
	canvasRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(canvasRaw, &doc); err != nil {
		return nil, AsError(err)
	}
	if revision := canvasRevision(doc); revision != expectedRevision {
		return nil, Conflict("revision_conflict", "画布已变化，请重新读取", map[string]any{"currentRevision": revision})
	}
	node := findDocNode(doc, nodeID)
	if node == nil {
		return nil, NotFound("node_not_found", "节点不属于指定画布")
	}
	if node["type"] != kind {
		return nil, InvalidArg("node_kind_mismatch", "外部素材与参考节点类型不一致")
	}
	metadata, _ := node["metadata"].(map[string]any)
	if metadata == nil {
		metadata = map[string]any{}
		node["metadata"] = metadata
	}
	if taskID, _ := metadata["taskId"].(string); taskID != "" {
		return nil, PreconditionFailed("node_has_task", "请使用独立参考节点，不覆盖已有任务节点", nil)
	}
	metadata["assetId"] = ext.ID
	metadata["providerAsset"] = ext.ProviderAsset
	delete(metadata, "storageKey")
	if strings.TrimSpace(ext.PreviewURL) != "" {
		metadata["content"] = strings.TrimSpace(ext.PreviewURL)
	} else {
		delete(metadata, "content")
	}
	metadata["nodeRole"] = "result"
	metadata["resultOrigin"] = "library"
	metadata["status"] = "success"
	for _, key := range []string{"width", "height", "naturalWidth", "naturalHeight", "durationMs", "bytes", "mimeType", "previewContent", "fileUpload"} {
		delete(metadata, key)
	}
	if strings.TrimSpace(ext.MimeType) != "" {
		metadata["mimeType"] = strings.TrimSpace(ext.MimeType)
	}
	if ext.Width > 0 {
		metadata["width"] = ext.Width
		metadata["naturalWidth"] = ext.Width
	}
	if ext.Height > 0 {
		metadata["height"] = ext.Height
		metadata["naturalHeight"] = ext.Height
	}
	if ext.DurationMs > 0 {
		metadata["durationMs"] = ext.DurationMs
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, canvasID, expectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"canvasId":        canvasID,
		"nodeId":          nodeID,
		"assetId":         ext.ID,
		"externalAssetId": ext.ID,
		"providerAsset":   ext.ProviderAsset,
		"node":            node,
		"revision":        summary.Revision,
		"referenceBound":  true,
	}, nil
}

func bindEntityAssetToNode(ctx *Context, canvasID, nodeID string, asset *model.Asset, expectedRevision int64) (any, error) {
	if strings.TrimSpace(asset.PrimaryVersionID) != "" {
		return nil, InvalidArg("legacy_versioned_character", "该项目版本化角色请通过角色工作台编辑或引用")
	}
	entityDoc, err := parseEntityAssetDocument(asset)
	if err != nil {
		return nil, InvalidArg("invalid_asset", "主体卡数据格式无效")
	}
	resolvedNodeID, node, revision, _, err := placeOrUpdateEntityOnCanvas(ctx, canvasID, expectedRevision, nodeID, entityDoc)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"canvasId":       canvasID,
		"nodeId":         resolvedNodeID,
		"assetId":        asset.ID,
		"category":       entityDoc.Category,
		"node":           node,
		"revision":       revision,
		"referenceBound": true,
	}, nil
}
