package canvas

import (
	"net/http"
	"regexp"
	"strings"

	"infinite-canvas/backend/internal/kernel"
)

var validStoryboardAssetRoles = map[string]bool{
	"character":   true,
	"environment": true,
	"prop":        true,
	"wardrobe":    true,
	"weapon":      true,
	"style":       true,
	"motion":      true,
	"audio":       true,
}

func isStoryboardEntityCardNode(node map[string]any) bool {
	if node == nil {
		return false
	}
	meta, _ := node["metadata"].(map[string]any)
	if meta == nil || meta["workflowKind"] != "character" {
		return false
	}
	assetID, _ := meta["characterAssetId"].(string)
	return strings.TrimSpace(assetID) != ""
}

func isStoryboardBindableAssetNode(node map[string]any) bool {
	if node == nil {
		return false
	}
	if isStoryboardEntityCardNode(node) {
		return true
	}
	switch canvasNodeType(node) {
	case "image", "drawing", "video", "audio":
		return true
	default:
		return false
	}
}

func isStoryboardVisualReferenceNode(node map[string]any) bool {
	if node == nil {
		return false
	}
	return canvasNodeType(node) == "image" || isStoryboardEntityCardNode(node)
}

// inferStoryboardAssetRole aligns with frontend storyboardAssetRoleForNode.
func inferStoryboardAssetRole(node map[string]any) string {
	if node == nil {
		return ""
	}
	meta, _ := node["metadata"].(map[string]any)
	if meta != nil {
		if ec, _ := meta["entityCategory"].(string); ec == "character" || ec == "environment" || ec == "prop" {
			return ec
		}
		if meta["workflowKind"] == "character" || meta["assetCategory"] == "character" {
			return "character"
		}
	}
	switch canvasNodeType(node) {
	case "audio":
		return "audio"
	case "video":
		return "motion"
	}
	if meta != nil {
		if meta["workflowKind"] == "styleboard" {
			return "style"
		}
		if ac, _ := meta["assetCategory"].(string); ac == "environment" || ac == "prop" {
			return ac
		}
	}
	if t := canvasNodeType(node); t == "image" || t == "drawing" {
		return "environment"
	}
	return ""
}

// defaultStoryboardRolePriority aligns with frontend defaultStoryboardRolePriority.
func defaultStoryboardRolePriority(role string) int {
	switch role {
	case "character":
		return 100
	case "environment":
		return 90
	case "prop", "weapon", "wardrobe":
		return 80
	case "motion", "audio":
		return 70
	default:
		return 60
	}
}

func normalizeStoryboardAssetBindings(doc map[string]any, scriptID string, bindings []StoryboardAssetBinding) ([]any, error) {
	out := make([]any, 0, len(bindings))
	seen := make(map[string]bool, len(bindings))
	for _, b := range bindings {
		targetID := strings.TrimSpace(b.NodeID)
		if targetID == "" {
			return nil, kernel.NewAppError(http.StatusBadRequest, "assetBindings 每项必须提供 nodeId")
		}
		if targetID == scriptID {
			return nil, kernel.NewAppError(http.StatusBadRequest, "分镜行不能绑定脚本节点自身: "+targetID)
		}
		if seen[targetID] {
			return nil, kernel.NewAppError(http.StatusBadRequest, "同一分镜行内 assetBindings 节点重复: "+targetID)
		}
		seen[targetID] = true
		node := findCanvasNode(doc, targetID)
		if node == nil {
			return nil, &kernel.AppError{
				Status:  http.StatusNotFound,
				Reason:  kernel.ErrorReason("node_not_in_canvas"),
				Message: "assetBindings 指向的节点不在这个画布: " + targetID,
			}
		}
		if !isStoryboardBindableAssetNode(node) {
			return nil, &kernel.AppError{
				Status:  http.StatusBadRequest,
				Reason:  kernel.ErrorReason("node_kind_mismatch"),
				Message: "assetBindings 仅支持主体卡、图片、画板、视频或音频节点，" + targetID + " 是 " + canvasNodeType(node),
			}
		}
		role := strings.TrimSpace(b.Role)
		if role == "" {
			role = inferStoryboardAssetRole(node)
		}
		if !validStoryboardAssetRoles[role] {
			return nil, kernel.NewAppError(http.StatusBadRequest, "不支持的 assetBindings role: "+role)
		}
		priority := defaultStoryboardRolePriority(role)
		if b.Priority != nil {
			priority = *b.Priority
			if priority < 0 {
				priority = 0
			} else if priority > 100 {
				priority = 100
			}
		}
		out = append(out, map[string]any{
			"nodeId":   targetID,
			"role":     role,
			"priority": float64(priority),
		})
	}
	return out, nil
}

// reconcileStoryboardRowReferenceEdges keeps storyboard-asset-reference edges targeting
// targetNodeID in sync with desiredRefs without disturbing user-drawn or output edges.
func reconcileStoryboardRowReferenceEdges(doc map[string]any, scriptID, rowID, targetNodeID string, desiredRefs []string) ([]string, []string) {
	desired := make(map[string]bool, len(desiredRefs))
	for _, id := range desiredRefs {
		if id != "" && id != scriptID && id != targetNodeID {
			desired[id] = true
		}
	}
	connections, _ := doc["connections"].([]any)
	kept := make([]any, 0, len(connections)+len(desired))
	existing := make(map[string]bool, len(connections))
	var created, deleted []string
	for _, raw := range connections {
		edge, ok := raw.(map[string]any)
		if ok && edge["toNodeId"] == targetNodeID {
			fromID, _ := edge["fromNodeId"].(string)
			if edge["relation"] == "storyboard-asset-reference" && edge["storyboardRowId"] == rowID && !desired[fromID] {
				if id, _ := edge["id"].(string); id != "" {
					deleted = append(deleted, id)
				}
				continue
			}
			if fromID != "" {
				existing[fromID] = true
			}
		}
		kept = append(kept, raw)
	}
	for _, fromID := range desiredRefs {
		if fromID == "" || fromID == scriptID || fromID == targetNodeID || existing[fromID] {
			continue
		}
		id := newStoryboardEdgeID()
		kept = append(kept, map[string]any{
			"id":              id,
			"fromNodeId":      fromID,
			"toNodeId":        targetNodeID,
			"relation":        "storyboard-asset-reference",
			"storyboardRowId": rowID,
		})
		existing[fromID] = true
		created = append(created, id)
	}
	doc["connections"] = kept
	return created, deleted
}

func storyboardRowAssetBindingIDs(row map[string]any) map[string]bool {
	out := map[string]bool{}
	items, _ := row["assetBindings"].([]any)
	for _, raw := range items {
		if b, ok := raw.(map[string]any); ok {
			if id, _ := b["nodeId"].(string); id != "" {
				out[id] = true
			}
		}
	}
	return out
}

// removeStoryboardRowInboundEdges deletes UI row-handle edges (`toHandleId: "row:<rowId>"`)
// whose source node was removed from row.assetBindings, matching frontend syncBoundStoryboardTargetsForRows.
func removeStoryboardRowInboundEdges(doc map[string]any, scriptID, rowID string, removedIDs map[string]bool) []string {
	if len(removedIDs) == 0 {
		return nil
	}
	connections, _ := doc["connections"].([]any)
	kept := make([]any, 0, len(connections))
	handle := "row:" + rowID
	var deleted []string
	for _, raw := range connections {
		edge, ok := raw.(map[string]any)
		if ok && edge["toNodeId"] == scriptID && edge["toHandleId"] == handle {
			if fromID, _ := edge["fromNodeId"].(string); removedIDs[fromID] {
				if id, _ := edge["id"].(string); id != "" {
					deleted = append(deleted, id)
				}
				continue
			}
		}
		kept = append(kept, raw)
	}
	if len(deleted) > 0 {
		doc["connections"] = kept
	}
	return deleted
}

var generatedStoryboardRefHeaderPattern = regexp.MustCompile(`^参考资产：(?:\s*@\[node:[^\]]+\])*\s*$`)

// syncBoundStoryboardNodeReferenceHeader keeps a UI-materialized machine-generated
// `参考资产：@[node:...]` first line on target.metadata.composerContent aligned with
// target's current visual reference incoming edges. Plain prompts and hand-written headers
// are left untouched.
func syncBoundStoryboardNodeReferenceHeader(doc map[string]any, scriptID string, target map[string]any) bool {
	if target == nil {
		return false
	}
	meta, _ := target["metadata"].(map[string]any)
	if meta == nil {
		return false
	}
	composer, ok := meta["composerContent"].(string)
	if !ok || composer == "" {
		return false
	}
	oldPrefix, body := splitStoryboardReferencePrefix(composer)
	if oldPrefix == "" || !generatedStoryboardRefHeaderPattern.MatchString(oldPrefix) {
		return false
	}
	targetID, _ := target["id"].(string)
	connections, _ := doc["connections"].([]any)
	seen := map[string]bool{}
	mentions := []string{}
	for _, raw := range connections {
		edge, ok := raw.(map[string]any)
		if !ok || edge["toNodeId"] != targetID {
			continue
		}
		if edge["relation"] == "storyboard-output" {
			continue
		}
		fromID, _ := edge["fromNodeId"].(string)
		if fromID == "" || fromID == scriptID || fromID == targetID || seen[fromID] {
			continue
		}
		if !isStoryboardVisualReferenceNode(findCanvasNode(doc, fromID)) {
			continue
		}
		seen[fromID] = true
		mentions = append(mentions, "@[node:"+fromID+"]")
	}
	nextComposer := body
	if len(mentions) > 0 {
		nextComposer = joinStoryboardReferencePrefix("参考资产："+strings.Join(mentions, " "), body)
	}
	if nextComposer == composer {
		return false
	}
	meta["composerContent"] = nextComposer
	return true
}
