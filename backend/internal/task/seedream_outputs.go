package task

import (
	"encoding/json"
	"qisitv/backend/internal/model"
	"strconv"
	"strings"
)

// A variable/multi-output single-root image response (Seedream sequential or
// layers, Nano Banana 3 autonomous multi-image or SVG+PNG layered output, etc.)
// is one paid task. Extra destinations derive from that task identity rather
// than all overwriting its single requested node.
func SeedreamOutputRoot(task model.Task) string {
	if task.Type != "canvas_image" {
		return ""
	}
	var input struct {
		Metadata struct {
			NodeID        string   `json:"nodeId"`
			OutputNodeIDs []string `json:"outputNodeIds"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil || len(input.Metadata.OutputNodeIDs) > 1 {
		return ""
	}
	if len(input.Metadata.OutputNodeIDs) == 1 {
		return strings.TrimSpace(input.Metadata.OutputNodeIDs[0])
	}
	return strings.TrimSpace(input.Metadata.NodeID)
}

func SeedreamOutputNodeID(task model.Task, index int) string {
	root := SeedreamOutputRoot(task)
	if root == "" || index < 0 || index > 99 {
		return ""
	}
	if index == 0 {
		return root
	}
	return "image-output-" + task.ID + "-" + strconv.Itoa(index)
}

func OutputBinding(task model.Task, index int) TargetBinding {
	binding := TargetBindingFromInput(task.InputJSON)
	if SeedreamOutputRoot(task) != "" {
		binding.NodeID = SeedreamOutputNodeID(task, index)
		return binding
	}
	if IsSecondaryMediaToolOutput(task, index) {
		binding.NodeID = ""
	}
	return binding
}

// IsSecondaryMediaToolOutput reports whether output index > 0 is a derived
// companion artifact (e.g. dubbed audio track on video_translation or extra
// stems on stem_separation) that must never bind onto the task's primary node.
func IsSecondaryMediaToolOutput(task model.Task, index int) bool {
	if index <= 0 {
		return false
	}
	return hasSecondaryMediaToolOutputs(task)
}

func hasSecondaryMediaToolOutputs(task model.Task) bool {
	if op := strings.TrimSpace(task.Operation); op == "video_translation" || op == "stem_separation" {
		return true
	}
	if strings.TrimSpace(task.InputJSON) == "" {
		return false
	}
	var input struct {
		Metadata struct {
			VideoOperation string `json:"videoOperation"`
			AudioOperation string `json:"audioOperation"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil {
		return false
	}
	return strings.TrimSpace(input.Metadata.VideoOperation) == "video_translation" ||
		strings.TrimSpace(input.Metadata.AudioOperation) == "stem_separation"
}

// FrozenOutputNodeIDs returns the destination each output of a multi-output
// image task was frozen to before submission, or nil. Seedream tasks with one
// root derive their outputs from SeedreamOutputRoot instead.
func FrozenOutputNodeIDs(task model.Task) []string {
	if task.Type != "canvas_image" || SeedreamOutputRoot(task) != "" {
		return nil
	}
	var input struct {
		Metadata struct {
			OutputNodeIDs []string `json:"outputNodeIds"`
		} `json:"metadata"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil {
		return nil
	}
	return input.Metadata.OutputNodeIDs
}

// CanvasBindNodeID is the node one output must bind to: its frozen destination
// when the task froze one per output, otherwise fallback. The bind operation
// and the background scanner both use it, so the scanner never asks to bind
// an output to a node the operation will refuse.
func CanvasBindNodeID(task model.Task, outputIndex int, fallback string) string {
	if ids := FrozenOutputNodeIDs(task); len(ids) > 0 {
		if outputIndex < 0 || outputIndex >= len(ids) {
			return ""
		}
		return strings.TrimSpace(ids[outputIndex])
	}
	return strings.TrimSpace(fallback)
}
