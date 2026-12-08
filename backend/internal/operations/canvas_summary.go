package operations

import (
	"encoding/json"
	"strings"
)

// buildCanvasWriteSummary extracts a compact, deterministic canvas state
// snapshot from an already-loaded canvas document so external MCP/CLI callers
// immediately see the post-write node/edge counts and statuses without an extra
// canvas.digest round-trip.
func buildCanvasWriteSummary(canvasID string, raw []byte) *CanvasWriteSummary {
	if strings.TrimSpace(canvasID) == "" || len(raw) == 0 {
		return nil
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil
	}
	rev := canvasRevision(doc)
	rawNodes := canvasNodes(doc)
	countsByType := map[string]int{}
	statusCounts := map[string]int{}
	for _, candidate := range rawNodes {
		node, ok := candidate.(map[string]any)
		if !ok {
			continue
		}
		if nodeType := digestString(node, "type"); nodeType != "" {
			countsByType[nodeType]++
		}
		meta, _ := node["metadata"].(map[string]any)
		if status := digestString(meta, "status"); status != "" {
			statusCounts[status]++
		}
	}
	edges, _ := doc["connections"].([]any)
	summary := &CanvasWriteSummary{
		CanvasID:  strings.TrimSpace(canvasID),
		Revision:  rev,
		NodeCount: len(rawNodes),
		EdgeCount: len(edges),
	}
	if len(countsByType) > 0 {
		summary.CountsByType = countsByType
	}
	if len(statusCounts) > 0 {
		summary.StatusCounts = statusCounts
	}
	return summary
}
