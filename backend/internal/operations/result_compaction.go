package operations

import (
	"encoding/json"
	"strings"
)

// compactResultWithoutKeys returns a StorageCompactor that shallow-copies a
// map result and removes the listed top-level keys before persisting into
// agent_op_records.result_json. The caller's live response stays untouched.
func compactResultWithoutKeys(keys ...string) StorageCompactor {
	return func(result any) any {
		m, ok := result.(map[string]any)
		if !ok || m == nil {
			return result
		}
		needsCopy := false
		for _, k := range keys {
			if _, exists := m[k]; exists {
				needsCopy = true
				break
			}
		}
		if !needsCopy {
			return result
		}
		copied := make(map[string]any, len(m))
		for k, v := range m {
			copied[k] = v
		}
		for _, k := range keys {
			delete(copied, k)
		}
		return copied
	}
}

// projectCanvasDocumentPatchReplay re-reads and attaches the live canvas
// document on idempotent replay when the original patch observed a concurrent
// advance or preserved server media, keeping network-retry clients in sync
// without storing full canvas snapshots in agent_op_records.
func projectCanvasDocumentPatchReplay(ctx *Context, params json.RawMessage, stored any) (any, error) {
	storedMap, ok := stored.(map[string]any)
	if !ok || storedMap == nil {
		return stored, nil
	}
	if _, hasDoc := storedMap["document"]; hasDoc {
		return storedMap, nil
	}
	serverAdvanced, _ := storedMap["serverAdvanced"].(bool)
	mediaPreserved, _ := storedMap["mediaPreserved"].(bool)
	if !serverAdvanced && !mediaPreserved {
		return storedMap, nil
	}
	canvasID, _ := storedMap["canvasId"].(string)
	if strings.TrimSpace(canvasID) == "" {
		var args struct {
			CanvasID string `json:"canvasId"`
		}
		if json.Unmarshal(params, &args) == nil {
			canvasID = args.CanvasID
		}
	}
	canvasID = strings.TrimSpace(canvasID)
	if canvasID == "" || ctx == nil || ctx.Domain == nil {
		return storedMap, nil
	}
	raw, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		if isNotFoundError(err) {
			return storedMap, nil
		}
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, AsError(err)
	}
	projected := make(map[string]any, len(storedMap)+1)
	for k, v := range storedMap {
		projected[k] = v
	}
	projected["document"] = doc
	if rev := canvasRevision(doc); rev > 0 {
		projected["revision"] = rev
	}
	if title, ok := doc["title"].(string); ok {
		projected["title"] = title
	}
	if updatedAt, exists := doc["updatedAt"]; exists && updatedAt != nil {
		projected["updatedAt"] = updatedAt
	}
	return projected, nil
}
