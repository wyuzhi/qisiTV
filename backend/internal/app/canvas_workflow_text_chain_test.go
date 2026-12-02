package app

import (
	"encoding/json"
	"strings"
	"testing"

	cw "infinite-canvas/backend/internal/canvasworkflow"
	"infinite-canvas/backend/internal/model"
)

func TestCanvasWorkflowChainedTextPromptContextSaveAndMaterialize(t *testing.T) {
	s, db, _ := workflowFixture(t)
	s.mode = serviceModeLocal
	cfg := `{"channels":[{"id":"custom","baseUrl":"https://example.test/v1","apiKey":"current-key","enabled":true,"models":["text-model"],"modelProfiles":[{"model":"text-model","protocol":"chat-completion","capability":"text"}]}]}`
	if err := s.SaveLocalModelConfig([]byte(cfg)); err != nil {
		t.Fatal(err)
	}

	// Reproduce Issue #699: 原始输入("小猫钓鱼") -> 故事大纲 -> 分镜脚本 -> 场景描述
	// Downstream prompts give instructions referencing upstream concepts without
	// copying upstream text verbatim or typing @[node:...].
	d := cw.Definition{
		Version:             1,
		PresentationVersion: 1,
		Nodes: []cw.Node{
			{ID: "step-raw", Title: "原始输入", Role: "input", MediaType: "text", Text: "小猫钓鱼"},
			{ID: "step-outline", Title: "故事大纲", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::text-model", "prompt": "根据原始输入生成故事大纲"}},
			{ID: "step-storyboard", Title: "分镜脚本", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::text-model", "prompt": "根据故事大纲生成分镜脚本"}},
			{ID: "step-scene", Title: "场景描述", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::text-model", "prompt": "根据分镜脚本生成场景描述"}},
		},
		Edges: []cw.Edge{
			{From: "step-raw", To: "step-outline", FromPort: "output", ToPort: "prompt", Order: 0},
			{From: "step-outline", To: "step-storyboard", FromPort: "output", ToPort: "prompt", Order: 0},
			{From: "step-storyboard", To: "step-scene", FromPort: "output", ToPort: "prompt", Order: 0},
		},
		OutputNodeIDs: []string{"step-scene"},
	}

	created, err := s.workflowTemplates().Create("owner", cw.CreateRequest{Name: "故事分镜工作流", Definition: d})
	if err != nil {
		t.Fatalf("Create chained text workflow failed: %v", err)
	}

	// Editor round-trip and re-save after modifying default text must keep working.
	editor, err := s.workflowTemplates().Editor("owner", created.ID, created.Revision)
	if err != nil {
		t.Fatalf("Editor() failed: %v", err)
	}
	for i := range editor.Workflow.Definition.Nodes {
		if editor.Workflow.Definition.Nodes[i].ID == "step-raw" {
			editor.Workflow.Definition.Nodes[i].Text = "小狗探险"
		}
	}
	updated, err := s.workflowTemplates().Update("owner", created.ID, cw.UpdateRequest{
		Name:             created.Name,
		ExpectedRevision: created.Revision,
		Definition:       editor.Workflow.Definition,
	})
	if err != nil {
		t.Fatalf("Update chained text workflow failed: %v", err)
	}

	var row model.CanvasWorkflow
	if err := db.First(&row, "id = ?", updated.ID).Error; err != nil {
		t.Fatal(err)
	}
	plain, err := s.decryptSettingSecret(row.RecipeCipher)
	if err != nil {
		t.Fatal(err)
	}
	var recipes workflowRecipes
	if err := json.Unmarshal([]byte(plain), &recipes); err != nil {
		t.Fatal(err)
	}
	nodes := map[string]cw.Node{}
	for _, n := range updated.Definition.Nodes {
		nodes[n.ID] = n
	}

	// Materialize step 1: 故事大纲 receives 原始输入 context + its own instruction.
	outlineReq, err := s.materializeCanvasWorkflowRequest("owner", "op-outline", recipes["step-outline"], nodes, map[string]*cw.Step{
		"step-raw": {Status: "succeeded", Text: "小狗探险"},
	})
	if err != nil {
		t.Fatalf("materialize outline failed: %v", err)
	}
	if !strings.Contains(outlineReq.Prompt, "【原始输入】\n小狗探险") || !strings.Contains(outlineReq.Prompt, "根据原始输入生成故事大纲") {
		t.Fatalf("outline prompt = %q, want upstream context + instruction", outlineReq.Prompt)
	}

	// Materialize step 2: 分镜脚本 receives 故事大纲 output + preserves its own instruction.
	storyboardReq, err := s.materializeCanvasWorkflowRequest("owner", "op-storyboard", recipes["step-storyboard"], nodes, map[string]*cw.Step{
		"step-outline": {Status: "succeeded", Text: "第一幕：小狗踏上山路"},
	})
	if err != nil {
		t.Fatalf("materialize storyboard failed: %v", err)
	}
	if !strings.Contains(storyboardReq.Prompt, "【故事大纲】\n第一幕：小狗踏上山路") || !strings.Contains(storyboardReq.Prompt, "根据故事大纲生成分镜脚本") {
		t.Fatalf("storyboard prompt = %q, want outline context + instruction", storyboardReq.Prompt)
	}

	// Materialize step 3: 场景描述 receives 分镜脚本 output + preserves its own instruction.
	sceneReq, err := s.materializeCanvasWorkflowRequest("owner", "op-scene", recipes["step-scene"], nodes, map[string]*cw.Step{
		"step-storyboard": {Status: "succeeded", Text: "镜头1：清晨阳光穿过树林"},
	})
	if err != nil {
		t.Fatalf("materialize scene failed: %v", err)
	}
	if !strings.Contains(sceneReq.Prompt, "【分镜脚本】\n镜头1：清晨阳光穿过树林") || !strings.Contains(sceneReq.Prompt, "根据分镜脚本生成场景描述") {
		t.Fatalf("scene prompt = %q, want storyboard context + instruction", sceneReq.Prompt)
	}
}

func TestCanvasWorkflowMultipleTextContextAndEmptyPromptPassThrough(t *testing.T) {
	s, db, _ := workflowFixture(t)
	s.mode = serviceModeLocal
	cfg := `{"channels":[{"id":"custom","baseUrl":"https://example.test/v1","apiKey":"current-key","enabled":true,"models":["text-model"],"modelProfiles":[{"model":"text-model","protocol":"chat-completion","capability":"text"}]}]}`
	if err := s.SaveLocalModelConfig([]byte(cfg)); err != nil {
		t.Fatal(err)
	}

	d := cw.Definition{
		Version:             1,
		PresentationVersion: 1,
		Nodes: []cw.Node{
			{ID: "t1", Title: "主题", Role: "input", MediaType: "text", Text: "太空猫"},
			{ID: "t2", Title: "风格要求", Role: "input", MediaType: "text", Text: "水彩绘本风"},
			{ID: "merge", Title: "合并提示词", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::text-model", "prompt": "整合为一段完整描述"}},
			{ID: "passthrough", Title: "直出扩写", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::text-model", "prompt": ""}},
		},
		Edges: []cw.Edge{
			{From: "t1", To: "merge", FromPort: "output", ToPort: "prompt", Order: 0},
			{From: "t2", To: "merge", FromPort: "output", ToPort: "prompt", Order: 1},
			{From: "merge", To: "passthrough", FromPort: "output", ToPort: "prompt", Order: 0},
		},
		OutputNodeIDs: []string{"passthrough"},
	}

	created, err := s.workflowTemplates().Create("owner", cw.CreateRequest{Name: "多文本输入", Definition: d})
	if err != nil {
		t.Fatalf("Create multi-text workflow failed: %v", err)
	}
	var row model.CanvasWorkflow
	if err := db.First(&row, "id = ?", created.ID).Error; err != nil {
		t.Fatal(err)
	}
	plain, err := s.decryptSettingSecret(row.RecipeCipher)
	if err != nil {
		t.Fatal(err)
	}
	var recipes workflowRecipes
	if err := json.Unmarshal([]byte(plain), &recipes); err != nil {
		t.Fatal(err)
	}
	nodes := map[string]cw.Node{}
	for _, n := range created.Definition.Nodes {
		nodes[n.ID] = n
	}

	mergeReq, err := s.materializeCanvasWorkflowRequest("owner", "op-merge", recipes["merge"], nodes, map[string]*cw.Step{
		"t1": {Status: "succeeded", Text: "太空猫"},
		"t2": {Status: "succeeded", Text: "水彩绘本风"},
	})
	if err != nil {
		t.Fatalf("materialize merge failed: %v", err)
	}
	wantMerge := "【主题】\n太空猫\n\n【风格要求】\n水彩绘本风\n\n整合为一段完整描述"
	if mergeReq.Prompt != wantMerge {
		t.Fatalf("merge prompt = %q, want %q", mergeReq.Prompt, wantMerge)
	}

	passReq, err := s.materializeCanvasWorkflowRequest("owner", "op-pass", recipes["passthrough"], nodes, map[string]*cw.Step{
		"merge": {Status: "succeeded", Text: "一只漂浮在星云间的水彩小猫"},
	})
	if err != nil {
		t.Fatalf("materialize passthrough failed: %v", err)
	}
	if passReq.Prompt != "一只漂浮在星云间的水彩小猫" {
		t.Fatalf("passthrough prompt = %q, want direct upstream text", passReq.Prompt)
	}
}

func TestCanvasWorkflowClearingDownstreamPromptPersistsOnUpdate(t *testing.T) {
	s, db, _ := workflowFixture(t)
	s.mode = serviceModeLocal
	cfg := `{"channels":[{"id":"custom","baseUrl":"https://example.test/v1","apiKey":"current-key","enabled":true,"models":["text-model"],"modelProfiles":[{"model":"text-model","protocol":"chat-completion","capability":"text"}]}]}`
	if err := s.SaveLocalModelConfig([]byte(cfg)); err != nil {
		t.Fatal(err)
	}

	d := cw.Definition{
		Version:             1,
		PresentationVersion: 1,
		Nodes: []cw.Node{
			{ID: "step-raw", Title: "原始输入", Role: "input", MediaType: "text", Text: "小猫钓鱼"},
			{ID: "step-outline", Title: "故事大纲", Role: "operation", MediaType: "text", OperationID: "generate.text", OperationVersion: 1, Config: map[string]any{"modelOption": "custom::text-model", "prompt": "旧的下游指令"}},
		},
		Edges: []cw.Edge{
			{From: "step-raw", To: "step-outline", FromPort: "output", ToPort: "prompt", Order: 0},
		},
		OutputNodeIDs: []string{"step-outline"},
	}

	created, err := s.workflowTemplates().Create("owner", cw.CreateRequest{Name: "清空下游提示词测试", Definition: d})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	editor, err := s.workflowTemplates().Editor("owner", created.ID, created.Revision)
	if err != nil {
		t.Fatalf("Editor failed: %v", err)
	}
	for i := range editor.Workflow.Definition.Nodes {
		if editor.Workflow.Definition.Nodes[i].ID == "step-outline" {
			editor.Workflow.Definition.Nodes[i].Config["prompt"] = ""
		}
	}
	updated, err := s.workflowTemplates().Update("owner", created.ID, cw.UpdateRequest{
		Name:             created.Name,
		ExpectedRevision: created.Revision,
		Definition:       editor.Workflow.Definition,
	})
	if err != nil {
		t.Fatalf("Update clearing prompt failed: %v", err)
	}

	reloadedEditor, err := s.workflowTemplates().Editor("owner", updated.ID, updated.Revision)
	if err != nil {
		t.Fatalf("reloaded Editor failed: %v", err)
	}
	for _, node := range reloadedEditor.Workflow.Definition.Nodes {
		if node.ID == "step-outline" {
			if got, _ := node.Config["prompt"].(string); got != "" {
				t.Fatalf("Editor prompt = %q, want empty string after clearing", got)
			}
		}
	}

	var row model.CanvasWorkflow
	if err := db.First(&row, "id = ?", updated.ID).Error; err != nil {
		t.Fatal(err)
	}
	plain, err := s.decryptSettingSecret(row.RecipeCipher)
	if err != nil {
		t.Fatal(err)
	}
	var recipes workflowRecipes
	if err := json.Unmarshal([]byte(plain), &recipes); err != nil {
		t.Fatal(err)
	}
	nodes := map[string]cw.Node{}
	for _, n := range updated.Definition.Nodes {
		nodes[n.ID] = n
	}
	req, err := s.materializeCanvasWorkflowRequest("owner", "op-cleared", recipes["step-outline"], nodes, map[string]*cw.Step{
		"step-raw": {Status: "succeeded", Text: "新的输入文本"},
	})
	if err != nil {
		t.Fatalf("Materialize failed: %v", err)
	}
	if req.Prompt != "新的输入文本" || strings.Contains(req.Prompt, "旧的下游指令") {
		t.Fatalf("materialized prompt = %q, want pure upstream text without resurrected old prompt", req.Prompt)
	}
}
