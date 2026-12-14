package canvas

import (
	"fmt"
	"strings"
)

// PrepareSeedreamOutputs expands a variable response once, in the same owned
// canvas document as its original node. Persisted IDs also act as tombstones:
// deleting a generated sibling must not make the recovery worker recreate it.
func (s *Service) PrepareSeedreamOutputs(userID, canvasID, rootID, taskID string, outputs []TaskOutputBind, layers map[int]map[string]any) (TaskOutputBindResult, bool, error) {
	for attempt := 0; attempt < bindRevisionAttempts; attempt++ {
		doc, err := s.loadCanvasDoc(userID, canvasID)
		if err != nil {
			return TaskOutputBindResult{}, false, err
		}
		if !prepareSeedreamOutputs(doc, rootID, taskID, outputs, layers) {
			return TaskOutputBindResult{}, false, nil
		}
		s.reconcileBoundCanvasDocMediaAssets(userID, doc, "")
		expected := canvasRevisionValue(doc)
		if expected <= 0 {
			expected = 1
		}
		summary, err := s.saveCanvasDocWithRevision(userID, canvasID, doc, expected)
		if err == nil {
			var root map[string]any
			if found := findCanvasNode(doc, rootID); found != nil {
				root = cloneNode(found)
			}
			return TaskOutputBindResult{Revision: summary.Revision, Node: root}, true, nil
		}
		if !isCanvasRevisionConflict(err) {
			return TaskOutputBindResult{}, false, err
		}
	}
	return TaskOutputBindResult{}, false, canvasRevisionConflict()
}

func prepareSeedreamOutputs(doc map[string]any, rootID, taskID string, outputs []TaskOutputBind, layers map[int]map[string]any) bool {
	if len(outputs) < 2 {
		return false
	}
	root := findCanvasNode(doc, rootID)
	if root == nil || nodeString(nodeMetadata(root), "taskId") != taskID {
		return false
	}
	meta := nodeMetadata(root)
	declared := map[string]bool{}
	if ids, ok := meta["generationOutputNodeIds"].([]any); ok {
		for _, id := range ids {
			if text, ok := id.(string); ok {
				declared[text] = true
			}
		}
	}
	nodes := canvasDocNodes(doc)
	changed := false
	var layerNodes []map[string]any
	var layerSource map[string]any
	layerMode := nodeString(meta, "seedreamMode") == "layers"
	if layerMode {
		layerSource = seedreamLayerSource(doc, rootID)
	}
	// Preserve an immutable source for sibling settings while restoring output 0.
	template := cloneNode(root)
	x, y := seedreamNodePosition(root)
	width := seedreamNumber(root, "width", 340)
	height := seedreamNumber(root, "height", 240)
	for _, output := range outputs {
		if output.NodeID == "" || output.TaskID != taskID || output.OutputIndex < 0 || output.OutputIndex > 99 || declared[output.NodeID] {
			continue
		}
		node := findCanvasNode(doc, output.NodeID)
		if output.OutputIndex == 0 {
			node = root
		} else if node != nil {
			continue
		} else {
			node = cloneNode(template)
			node["id"] = output.NodeID
			if layerSource == nil {
				px, py := x+width+80, y+float64(output.OutputIndex-1)*(height+80)
				for tries := 0; tries < 1000 && seedreamPositionOccupied(nodes, px, py, width, height); tries++ {
					py += height + 80
				}
				node["position"] = map[string]any{"x": px, "y": py}
			}
			node["title"] = fmt.Sprintf("%s · %d", nodeString(template, "title"), output.OutputIndex+1)
			childMeta := nodeMetadata(node)
			for _, key := range []string{"generationEffectKeys", "generationOutputNodeIds", "batchRootId", "batchChildIds", "primaryImageId", "assetId", "content", "storageKey", "previewContent", "imageLayer", "providerAsset", "imageHistory", "imageHistoryRemovedIds", "mimeType", "bytes", "naturalWidth", "naturalHeight"} {
				delete(childMeta, key)
			}
			if layerMode {
				for _, key := range []string{"locked", "manualSize", "freeResize"} {
					delete(childMeta, key)
				}
			}
			childMeta["isBatchRoot"] = false
			node["metadata"] = childMeta
			nodes = append(nodes, node)
			doc["nodes"] = nodes
		}
		nm := nodeMetadata(node)
		if output.OutputIndex != 0 || !alreadyBound(nm, output) {
			applyGenerationBindMetadata(nm, output)
		}
		nm["taskOutputIndex"] = output.OutputIndex
		if layer, ok := layers[output.OutputIndex]; ok {
			nm["imageLayer"] = layer
			if name, _ := layer["name"].(string); strings.TrimSpace(name) != "" {
				if output.OutputIndex > 0 || isDefaultSeedreamLayerRootTitle(nodeString(node, "title")) {
					node["title"] = strings.TrimSpace(name)
				}
			} else if output.OutputIndex == 0 && isDefaultSeedreamLayerRootTitle(nodeString(node, "title")) {
				if bg, _ := layer["background"].(string); strings.EqualFold(strings.TrimSpace(bg), "opaque") {
					node["title"] = "背景图层"
				}
			}
		}
		node["metadata"] = nm
		if layerSource != nil {
			layerNodes = append(layerNodes, node)
		}
		declared[output.NodeID] = true
		changed = true
	}
	if !changed {
		return false
	}
	if len(layerNodes) > 0 {
		arrangeSeedreamLayerBatch(doc, layerSource, layerNodes)
	}
	ids := make([]any, 0, len(declared))
	// Output indices, not map iteration, define stable document order.
	for _, output := range outputs {
		if declared[output.NodeID] {
			ids = append(ids, output.NodeID)
		}
	}
	for _, id := range metaIDs(meta["generationOutputNodeIds"]) {
		found := false
		for _, v := range ids {
			if v == id {
				found = true
				break
			}
		}
		if !found {
			ids = append(ids, id)
		}
	}
	rm := nodeMetadata(root)
	rm["generationOutputNodeIds"] = ids
	root["metadata"] = rm
	return true
}
func isDefaultSeedreamLayerRootTitle(title string) bool {
	trimmed := strings.TrimSpace(title)
	return trimmed == "" || trimmed == "图层拆分"
}

func metaIDs(value any) []string {
	var out []string
	if a, ok := value.([]any); ok {
		for _, v := range a {
			if s, ok := v.(string); ok {
				out = append(out, s)
			}
		}
	}
	return out
}
func seedreamNumber(n map[string]any, key string, fallback float64) float64 {
	switch v := n[key].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	default:
		return fallback
	}
}
func seedreamNodePosition(n map[string]any) (float64, float64) {
	p, _ := n["position"].(map[string]any)
	return seedreamNumber(p, "x", 0), seedreamNumber(p, "y", 0)
}
func seedreamPositionOccupied(nodes []any, x, y, w, h float64) bool {
	for _, raw := range nodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		nx, ny := seedreamNodePosition(n)
		nw := seedreamNumber(n, "width", 340)
		nh := seedreamNumber(n, "height", 240)
		if x < nx+nw+20 && x+w+20 > nx && y < ny+nh+20 && y+h+20 > ny {
			return true
		}
	}
	return false
}
