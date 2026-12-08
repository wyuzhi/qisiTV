//go:build js && wasm

// The browser worker starts a fresh instance for each offline export.
package main

import (
	"encoding/json"
	"syscall/js"

	"qisitv/backend/internal/editing"
)

type compileRequest struct {
	Timeline editing.Project      `json:"timeline"`
	Sources  []editing.SourceMeta `json:"sources"`
	Options  editing.Options      `json:"options"`
}

func main() {
	var req compileRequest
	window := js.Global()
	if err := json.Unmarshal([]byte(window.Get("timelinePlanInput").String()), &req); err != nil {
		window.Set("timelinePlanError", err.Error())
		return
	}
	plan, err := editing.Compile(req.Timeline, req.Sources, req.Options)
	if err != nil {
		window.Set("timelinePlanError", err.Error())
		return
	}
	out, err := json.Marshal(plan)
	if err != nil {
		window.Set("timelinePlanError", err.Error())
		return
	}
	window.Set("timelinePlanOutput", string(out))
}
