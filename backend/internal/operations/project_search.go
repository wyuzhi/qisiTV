package operations

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
	localtask "infinite-canvas/backend/internal/task"
	"infinite-canvas/backend/internal/taskbinding"
)

func isSkippableSiblingResourceErr(err error) bool {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return true
	}
	var bindErr *taskbinding.Error
	if errors.As(err, &bindErr) {
		return bindErr.Reason == localtask.MaterializeErrorResourceMissing ||
			bindErr.Reason == localtask.MaterializeErrorResourceNotReady
	}
	return false
}

type ProjectSearch interface {
	SearchAgentProject(userID, canvasID, target, query, kind string, page, pageSize int) (any, error)
}

func CurrentAgentProject(repo *repository.Repository, activeProject func(userID, projectID string) (*model.Project, error), userID, canvasID string) (*model.CanvasProject, error) {
	current, err := repo.CanvasProjectForUser(userID, canvasID)
	if err != nil {
		return nil, kernel.Forbidden("当前画布不存在或不属于当前工作区")
	}
	if current.ProjectID != "" && activeProject != nil {
		if _, err := activeProject(userID, current.ProjectID); err != nil {
			return nil, err
		}
	}
	return current, nil
}

// canvasWorkspaceGroupID mirrors web canvasWorkspaceProjectId(): canvases in the
// same multi-canvas workspace project share payload_json.workspaceProjectId (or
// default to their own canvas ID when standalone).
func canvasWorkspaceGroupID(row *model.CanvasProject) string {
	if row == nil {
		return ""
	}
	trimmed := strings.TrimSpace(row.PayloadJSON)
	if trimmed != "" && strings.Contains(trimmed, "workspaceProjectId") {
		var doc struct {
			WorkspaceProjectID string `json:"workspaceProjectId"`
		}
		if json.Unmarshal([]byte(trimmed), &doc) == nil {
			if wsID := strings.TrimSpace(doc.WorkspaceProjectID); wsID != "" && len(wsID) <= 128 {
				return wsID
			}
		}
	}
	return strings.TrimSpace(row.ID)
}

func verifiedWorkspaceGroupID(repo *repository.Repository, userID string, current *model.CanvasProject) string {
	groupID := canvasWorkspaceGroupID(current)
	if groupID == "" || current == nil || groupID == strings.TrimSpace(current.ID) {
		return groupID
	}
	// Require the declared workspace root canvas to exist and belong to userID with empty project_id;
	// dangling or spoofed root IDs fall back to isolating current to itself.
	root, err := repo.CanvasProjectForUser(userID, groupID)
	if err != nil || strings.TrimSpace(root.ProjectID) != "" {
		return strings.TrimSpace(current.ID)
	}
	return groupID
}

func workspaceSiblingCanvases(repo *repository.Repository, userID string, current *model.CanvasProject) ([]model.CanvasProject, error) {
	if current == nil {
		return nil, nil
	}
	groupID := verifiedWorkspaceGroupID(repo, userID, current)
	if groupID == "" {
		return []model.CanvasProject{*current}, nil
	}
	siblings, err := repo.WorkspaceSiblingCanvases(userID, groupID)
	if err != nil {
		return nil, err
	}
	seenCurrent := false
	for _, item := range siblings {
		if item.ID == current.ID {
			seenCurrent = true
			break
		}
	}
	if !seenCurrent {
		siblings = append([]model.CanvasProject{*current}, siblings...)
	}
	return siblings, nil
}

func canvasDisplaySearchTitle(row model.CanvasProject) string {
	var doc struct {
		CanvasTitle string `json:"canvasTitle"`
	}
	if strings.Contains(row.PayloadJSON, "canvasTitle") && json.Unmarshal([]byte(row.PayloadJSON), &doc) == nil {
		if ct := strings.TrimSpace(doc.CanvasTitle); ct != "" {
			return ct
		}
	}
	return row.Title
}

func ValidateProjectReference(repo *repository.Repository, activeProject func(userID, projectID string) (*model.Project, error), userID, canvasID, kind, id string) error {
	current, err := CurrentAgentProject(repo, activeProject, userID, canvasID)
	if err != nil {
		return err
	}
	trimmedID := strings.TrimSpace(id)
	if strings.TrimSpace(current.ProjectID) == "" {
		wsGroupID := verifiedWorkspaceGroupID(repo, userID, current)
		switch kind {
		case "canvas":
			if trimmedID != "" {
				other, err := repo.CanvasProjectForUser(userID, trimmedID)
				if err == nil && strings.TrimSpace(other.ProjectID) == "" && verifiedWorkspaceGroupID(repo, userID, other) == wsGroupID {
					return nil
				}
			}
		case "asset":
			// 允许访问属于当前用户且已真实绑定到当前画布或同一多画布工作区项目任意分集画布的素材（如跨集复用的角色/场景/道具主体卡）。
			if trimmedID != "" {
				if _, err := repo.AssetForUser(userID, trimmedID); err == nil {
					associatedAssets, _ := assistantturns.AssociatedReferences(json.RawMessage(current.PayloadJSON))
					if slices.Contains(associatedAssets, trimmedID) {
						return nil
					}
					siblings, sibErr := workspaceSiblingCanvases(repo, userID, current)
					if sibErr != nil {
						return sibErr
					}
					for _, sibling := range siblings {
						if sibling.ID == current.ID {
							continue
						}
						sibAssets, _ := assistantturns.AssociatedReferences(json.RawMessage(sibling.PayloadJSON))
						if slices.Contains(sibAssets, trimmedID) {
							return nil
						}
					}
				}
			}
		}
		return kernel.Forbidden("当前画布未关联项目，只能使用已引用的资源")
	}
	switch kind {
	case "asset":
		if _, err := repo.AssetForUser(userID, trimmedID); err != nil {
			return kernel.Forbidden("素材不属于当前项目")
		}
		linked, err := repo.ProjectAssetLinked(current.ProjectID, trimmedID)
		if err != nil {
			return err
		}
		if linked {
			return nil
		}
	case "canvas":
		other, err := repo.CanvasProjectForUser(userID, trimmedID)
		if err == nil && other.ProjectID == current.ProjectID {
			return nil
		}
	}
	return kernel.Forbidden("资源不属于当前画布的项目")
}

func agentAssetSearchItem(raw json.RawMessage) (map[string]any, error) {
	var payload struct {
		ID    string `json:"id"`
		Title string `json:"title"`
		Kind  string `json:"kind"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	return map[string]any{"assetId": payload.ID, "title": payload.Title, "kind": payload.Kind}, nil
}

func SearchProject(
	repo *repository.Repository,
	canvasSvc *canvas.Service,
	activeProject func(userID, projectID string) (*model.Project, error),
	ownedReadyResource func(userID, resourceID string) (*model.Resource, error),
	userID, canvasID, target, query, kind string,
	page, size int,
) (any, error) {
	current, err := CurrentAgentProject(repo, activeProject, userID, canvasID)
	if err != nil {
		return nil, err
	}
	result := map[string]any{"canvasId": canvasID, "projectId": current.ProjectID, "page": page, "pageSize": size, "items": []any{}, "total": int64(0), "hasMore": false}
	items := []any{}
	if target == "canvas" {
		if strings.TrimSpace(current.ProjectID) == "" {
			siblings, sibErr := workspaceSiblingCanvases(repo, userID, current)
			if sibErr != nil {
				return nil, sibErr
			}
			matched := make([]any, 0, len(siblings))
			lowerQuery := strings.ToLower(query)
			for _, sib := range siblings {
				displayTitle := canvasDisplaySearchTitle(sib)
				if strings.Contains(strings.ToLower(sib.Title), lowerQuery) || strings.Contains(strings.ToLower(displayTitle), lowerQuery) {
					matched = append(matched, map[string]any{"canvasId": sib.ID, "title": displayTitle, "revision": sib.Revision})
				}
			}
			result["total"] = int64(len(matched))
			result["hasMore"] = page*size < len(matched)
			start := (page - 1) * size
			if start < len(matched) {
				end := min(start+size, len(matched))
				items = append(items, matched[start:end]...)
			}
		} else {
			found, err := canvasSvc.UserCanvasProjectsPage(userID, page, size, current.ProjectID, query, "")
			if err != nil {
				return nil, err
			}
			for _, item := range found.Projects {
				items = append(items, map[string]any{"canvasId": item.ID, "title": item.Title, "revision": item.Revision, "nodeCount": item.NodeCount})
			}
			result["total"], result["hasMore"] = found.Total, found.HasMore
		}
	} else if current.ProjectID != "" {
		found, err := canvasSvc.UserAssetsPage(userID, page, size, canvas.UserAssetPageFilter{ProjectID: current.ProjectID, Query: query, Kind: kind})
		if err != nil {
			return nil, err
		}
		for _, raw := range found.Assets {
			item, err := agentAssetSearchItem(raw)
			if err != nil {
				return nil, err
			}
			items = append(items, item)
		}
		result["total"], result["hasMore"] = found.Total, found.HasMore
	} else {
		siblings, sibErr := workspaceSiblingCanvases(repo, userID, current)
		if sibErr != nil {
			return nil, sibErr
		}
		seenAssetIDs := map[string]bool{}
		ids, _ := assistantturns.AssociatedReferences(json.RawMessage(current.PayloadJSON))
		if len(ids) > 1000 {
			return nil, kernel.BadAuthRequest("当前画布关联素材过多，请缩小范围")
		}
		for _, id := range ids {
			if seenAssetIDs[id] {
				continue
			}
			seenAssetIDs[id] = true
			asset, err := repo.AssetForUser(userID, id)
			if err != nil {
				return nil, err
			}
			if (kind == "" || asset.Kind == kind) && strings.Contains(strings.ToLower(asset.Title), strings.ToLower(query)) {
				items = append(items, map[string]any{"assetId": asset.ID, "title": asset.Title, "kind": asset.Kind})
			}
		}
		for _, sibling := range siblings {
			if sibling.ID == current.ID {
				continue
			}
			sibIDs, _ := assistantturns.AssociatedReferences(json.RawMessage(sibling.PayloadJSON))
			for _, id := range sibIDs {
				if seenAssetIDs[id] || len(seenAssetIDs) >= 1000 {
					continue
				}
				seenAssetIDs[id] = true
				asset, err := repo.AssetForUser(userID, id)
				if err != nil {
					if errors.Is(err, gorm.ErrRecordNotFound) {
						continue
					}
					return nil, err
				}
				if (kind == "" || asset.Kind == kind) && strings.Contains(strings.ToLower(asset.Title), strings.ToLower(query)) {
					items = append(items, map[string]any{"assetId": asset.ID, "title": asset.Title, "kind": asset.Kind})
				}
			}
		}
		// Scan the current canvas first so earlier sibling episodes with many nodes can never starve it.
		orderedCanvases := make([]model.CanvasProject, 0, len(siblings))
		orderedCanvases = append(orderedCanvases, *current)
		for _, sibling := range siblings {
			if sibling.ID != current.ID {
				orderedCanvases = append(orderedCanvases, sibling)
			}
		}
		scannedNodes := 0
		for _, docCanvas := range orderedCanvases {
			var document struct {
				Nodes []map[string]any `json:"nodes"`
			}
			if err := json.Unmarshal([]byte(docCanvas.PayloadJSON), &document); err != nil {
				if docCanvas.ID == current.ID {
					return nil, err
				}
				continue
			}
			if docCanvas.ID == current.ID && len(document.Nodes) > 1000 {
				return nil, kernel.BadAuthRequest("当前画布节点过多，请缩小范围")
			}
			for _, node := range document.Nodes {
				if scannedNodes >= 1000 {
					break
				}
				scannedNodes++
				nodeKind, _ := node["type"].(string)
				title, _ := node["title"].(string)
				nodeID, _ := node["id"].(string)
				if (nodeKind != "image" && nodeKind != "video" && nodeKind != "audio") || (kind != "" && nodeKind != kind) || !strings.Contains(strings.ToLower(title), strings.ToLower(query)) {
					continue
				}
				raw, _ := json.Marshal(node)
				resources, err := ReferencedMediaResourceIDs(raw)
				if err != nil {
					return nil, err
				}
				if len(resources) == 0 || nodeID == "" {
					continue
				}
				skipMissing := false
				for _, rid := range resources {
					if _, err := ownedReadyResource(userID, rid); err != nil {
						if docCanvas.ID != current.ID && isSkippableSiblingResourceErr(err) {
							skipMissing = true
							break
						}
						return nil, err
					}
				}
				if skipMissing {
					continue
				}
				entry := map[string]any{"nodeId": nodeID, "title": title, "kind": nodeKind, "resourceIds": resources}
				if docCanvas.ID != current.ID {
					entry["canvasId"] = docCanvas.ID
				}
				items = append(items, entry)
			}
		}
		result["total"], result["hasMore"] = int64(len(items)), page*size < len(items)
		start := (page - 1) * size
		if start >= len(items) {
			items = []any{}
		} else {
			end := start + size
			if end > len(items) {
				end = len(items)
			}
			items = items[start:end]
		}
	}
	result["items"] = items
	return result, nil
}

func registerProjectSearchOps(r *Registry) {
	for _, target := range []string{"media", "canvas"} {
		kind := target
		r.Register(Op{AssistantCanvas: true, ID: "project." + kind + ".search", Summary: "在当前项目查找媒体或画布", ReadOnly: true, Scope: ScopeCanvas,
			Params: json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"query":{"type":"string"},"kind":{"type":"string","enum":["image","video","audio"]},"page":{"type":"integer"},"pageSize":{"type":"integer"}},"required":["canvasId"]}`),
			Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
				var args struct {
					CanvasID string `json:"canvasId"`
					Query    string `json:"query"`
					Kind     string `json:"kind"`
					Page     int    `json:"page"`
					PageSize int    `json:"pageSize"`
				}
				if err := decodeParams(raw, &args); err != nil {
					return nil, err
				}
				if args.CanvasID == "" || len(args.Query) > 256 || args.Page < 0 || args.Page > 10000 || args.PageSize < 0 || args.PageSize > 20 {
					return nil, InvalidArg("invalid_project_search", "搜索需要当前画布、有效页码，每页最多20条")
				}
				if args.Kind != "" && args.Kind != "image" && args.Kind != "video" && args.Kind != "audio" {
					return nil, InvalidArg("invalid_media_kind", "媒体类型无效")
				}
				if kind == "canvas" && args.Kind != "" {
					return nil, InvalidArg("unexpected_media_kind", "画布搜索不接收媒体类型")
				}
				port, ok := ctx.Domain.(ProjectSearch)
				if !ok {
					return nil, Unsupported("project_search_unavailable", "当前工作区无法搜索项目")
				}
				page, size := args.Page, args.PageSize
				if page == 0 {
					page = 1
				}
				if size == 0 {
					size = 20
				}
				result, err := port.SearchAgentProject(ctx.UserID, args.CanvasID, kind, args.Query, args.Kind, page, size)
				return sanitizeForClient(result), mapDomainError(err)
			}})
	}
}
