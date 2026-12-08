package canvasworkflow

import (
	"strings"
	"testing"
)

func TestCanvasWorkflowGraphValidation(t *testing.T) {
	valid := Definition{Version: 1, Nodes: []Node{{ID: "depth", Title: "Depth", Role: "depth", MediaType: "video"}, {ID: "video", Title: "Video", Role: "input", MediaType: "video"}}, Edges: []Edge{{From: "video", To: "depth"}}, OutputNodeIDs: []string{"depth"}}
	order, err := Validate(valid)
	if err != nil || len(order) != 2 || order[0].ID != "video" {
		t.Fatalf("dependency order=%+v err=%v", order, err)
	}
	for _, variant := range []string{"cycle", "disconnected input", "missing output", "no execution", "duplicate edge"} {
		t.Run(variant, func(t *testing.T) {
			d := valid
			d.Nodes = append([]Node(nil), valid.Nodes...)
			d.Edges = append([]Edge(nil), valid.Edges...)
			switch variant {
			case "cycle":
				d.Nodes[1].Role = "depth"
				d.Edges = append(d.Edges, Edge{From: "depth", To: "video"})
			case "disconnected input":
				d.Edges = nil
			case "missing output":
				d.OutputNodeIDs = []string{"unknown"}
			case "no execution":
				d.Nodes[0].Role = "constant"
			case "duplicate edge":
				d.Edges = append(d.Edges, d.Edges[0])
			}
			if _, err := Validate(d); err == nil {
				t.Fatal("invalid graph accepted")
			}
		})
	}
}

func TestCanvasWorkflowValidationErrorsUseTitlesAndChinesePorts(t *testing.T) {
	cases := []struct {
		name      string
		def       Definition
		wantParts []string
		forbid    []string
	}{
		{
			name: "missing required port uses node title and Chinese port label",
			def: Definition{
				Version: 1,
				Nodes: []Node{
					{ID: "step-internal-trim-99", Title: "片头裁剪", Role: "operation", MediaType: "video", OperationID: "video.trim", OperationVersion: 1, Config: map[string]any{"startSeconds": 0, "endSeconds": 3}},
				},
				OutputNodeIDs: []string{"step-internal-trim-99"},
			},
			wantParts: []string{"片头裁剪", "视频"},
			forbid:    []string{"step-internal-trim-99", " video"},
		},
		{
			name: "video merge minimum clips uses title and Chinese port label",
			def: Definition{
				Version: 1,
				Nodes: []Node{
					{ID: "step-in-1", Title: "片段一", Role: "input", MediaType: "video"},
					{ID: "step-merge-42", Title: "成片拼接", Role: "operation", MediaType: "video", OperationID: "video.merge", OperationVersion: 1},
				},
				Edges:         []Edge{{From: "step-in-1", To: "step-merge-42", FromPort: "output", ToPort: "videos", Order: 0}},
				OutputNodeIDs: []string{"step-merge-42"},
			},
			wantParts: []string{"成片拼接", "视频片段", "至少需要两个片段"},
			forbid:    []string{"step-merge-42", "videos"},
		},
		{
			name: "empty constant text uses title",
			def: Definition{
				Version: 1,
				Nodes: []Node{
					{ID: "step-const-7", Title: "固定旁白", Role: "constant", MediaType: "text", Text: "   "},
					{ID: "step-gen-1", Title: "故事大纲", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::m"}},
				},
				Edges:         []Edge{{From: "step-const-7", To: "step-gen-1", FromPort: "output", ToPort: "prompt"}},
				OutputNodeIDs: []string{"step-gen-1"},
			},
			wantParts: []string{"固定旁白", "内容不能为空"},
			forbid:    []string{"step-const-7"},
		},
		{
			name: "missing node title does not leak internal node id",
			def: Definition{
				Version: 1,
				Nodes: []Node{
					{ID: "step-secret-id-88", Title: "  ", Role: "input", MediaType: "text"},
				},
				OutputNodeIDs: []string{"step-secret-id-88"},
			},
			wantParts: []string{"未命名", "名称"},
			forbid:    []string{"step-secret-id-88"},
		},
		{
			name: "missing model option uses node title",
			def: Definition{
				Version: 1,
				Nodes: []Node{
					{ID: "step-gen-empty-model", Title: "分镜脚本", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"prompt": "生成分镜"}},
				},
				OutputNodeIDs: []string{"step-gen-empty-model"},
			},
			wantParts: []string{"分镜脚本", "请选择生成模型"},
			forbid:    []string{"step-gen-empty-model"},
		},
		{
			name: "port media type mismatch uses title and Chinese port label",
			def: Definition{
				Version: 1,
				Nodes: []Node{
					{ID: "step-img-1", Title: "角色图", Role: "input", MediaType: "image"},
					{ID: "step-trim-2", Title: "片段裁剪", Role: "operation", MediaType: "video", OperationID: "video.trim", OperationVersion: 1, Config: map[string]any{"startSeconds": 0, "endSeconds": 2}},
				},
				Edges:         []Edge{{From: "step-img-1", To: "step-trim-2", FromPort: "output", ToPort: "video"}},
				OutputNodeIDs: []string{"step-trim-2"},
			},
			wantParts: []string{"片段裁剪", "视频", "不匹配"},
			forbid:    []string{"step-trim-2", "step-img-1", " video"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Validate(tc.def)
			if err == nil {
				t.Fatalf("expected validation error, got nil")
			}
			msg := err.Error()
			for _, part := range tc.wantParts {
				if !strings.Contains(msg, part) {
					t.Errorf("error %q missing expected %q", msg, part)
				}
			}
			for _, bad := range tc.forbid {
				if strings.Contains(msg, bad) {
					t.Errorf("error %q leaked raw identifier %q", msg, bad)
				}
			}
		})
	}
}
