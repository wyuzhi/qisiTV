package operations_test

import (
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
)

func TestExternalMCPApprovalDigestRedactionAndMandateRejection(t *testing.T) {
	if !operations.IsEcosystemApprovalOp("mcp.tool.call") {
		t.Fatal("expected mcp.tool.call to be registered in IsEcosystemApprovalOp")
	}

	// Missing server or mcpTool must fail closed.
	for _, bad := range []string{
		`{}`,
		`{"server":"feishu"}`,
		`{"mcpTool":"reply_comment"}`,
		`{"server":"   ","mcpTool":"reply_comment"}`,
		`not-json`,
	} {
		if _, _, _, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "c1", json.RawMessage(bad)); err == nil {
			t.Fatalf("expected invalid params %s to fail closed", bad)
		}
	}

	// Canonical key ordering yields identical digest; changing any arg or secret yields different digest.
	paramsA := json.RawMessage(`{
		"server":"feishu-review",
		"mcpTool":"reply_comment",
		"destructive":true,
		"args":{
			"doc_id":"doc_123",
			"text":"已按审片意见修改镜头2",
			"api_key":"sk-super-secret-value-1",
			"nested":{
				"accessToken":"tok-hidden-alpha",
				"password":"pw-hidden-beta",
				"private_key":"pem-hidden-gamma",
				"signingKey":"sig-hidden-delta",
				"cookie":"sid=hidden-cookie",
				"credential":"cred-hidden",
				"authorization":"Bearer hidden-bearer"
			}
		}
	}`)
	paramsAReordered := json.RawMessage(`{
		"destructive":true,
		"mcpTool":"reply_comment",
		"server":"feishu-review",
		"args":{
			"nested":{
				"authorization":"Bearer hidden-bearer",
				"credential":"cred-hidden",
				"cookie":"sid=hidden-cookie",
				"signingKey":"sig-hidden-delta",
				"private_key":"pem-hidden-gamma",
				"password":"pw-hidden-beta",
				"accessToken":"tok-hidden-alpha"
			},
			"api_key":"sk-super-secret-value-1",
			"text":"已按审片意见修改镜头2",
			"doc_id":"doc_123"
		}
	}`)
	paramsTamperedSecret := json.RawMessage(`{
		"server":"feishu-review",
		"mcpTool":"reply_comment",
		"destructive":true,
		"args":{
			"doc_id":"doc_123",
			"text":"已按审片意见修改镜头2",
			"api_key":"sk-super-secret-value-2",
			"nested":{
				"accessToken":"tok-hidden-alpha",
				"password":"pw-hidden-beta",
				"private_key":"pem-hidden-gamma",
				"signingKey":"sig-hidden-delta",
				"cookie":"sid=hidden-cookie",
				"credential":"cred-hidden",
				"authorization":"Bearer hidden-bearer"
			}
		}
	}`)
	paramsTamperedArg := json.RawMessage(`{
		"server":"feishu-review",
		"mcpTool":"reply_comment",
		"destructive":true,
		"args":{
			"doc_id":"doc_999",
			"text":"已按审片意见修改镜头2",
			"api_key":"sk-super-secret-value-1"
		}
	}`)

	digestA, kindA, summaryA, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "c1", paramsA)
	if err != nil {
		t.Fatalf("ComputeEcosystemApprovalDigest failed: %v", err)
	}
	if kindA != operations.ApprovalKindExternalMCP {
		t.Fatalf("kind = %q, want %q", kindA, operations.ApprovalKindExternalMCP)
	}
	if !strings.Contains(summaryA, "feishu-review") || !strings.Contains(summaryA, "reply_comment") || !strings.Contains(summaryA, "高危") {
		t.Fatalf("unexpected summary: %q", summaryA)
	}
	for _, secret := range []string{
		"sk-super-secret-value-1",
		"tok-hidden-alpha",
		"pw-hidden-beta",
		"pem-hidden-gamma",
		"sig-hidden-delta",
		"hidden-cookie",
		"cred-hidden",
		"hidden-bearer",
	} {
		if strings.Contains(summaryA, secret) {
			t.Fatalf("summary leaked raw secret %q: %s", secret, summaryA)
		}
	}

	digestAReordered, _, _, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "c1", paramsAReordered)
	if err != nil {
		t.Fatalf("reordered digest failed: %v", err)
	}
	if digestA != digestAReordered {
		t.Fatalf("canonical digest mismatch: %s != %s", digestA, digestAReordered)
	}
	digestSecretChanged, _, _, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "c1", paramsTamperedSecret)
	if err != nil || digestSecretChanged == digestA {
		t.Fatalf("changing secret arg must change TargetDigest: same=%v err=%v", digestSecretChanged == digestA, err)
	}
	digestArgChanged, _, _, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "c1", paramsTamperedArg)
	if err != nil || digestArgChanged == digestA {
		t.Fatalf("changing normal arg must change TargetDigest: same=%v err=%v", digestArgChanged == digestA, err)
	}

	// Secret-only args summary must show [已脱敏] without leaking raw secret.
	_, _, secretOnlySummary, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "c1", json.RawMessage(`{
		"server":"feishu-http",
		"mcpTool":"auth_ping",
		"args":{"secret":"top-secret-999","token":"tok-999"}
	}`))
	if err != nil {
		t.Fatalf("secret-only summary failed: %v", err)
	}
	if strings.Contains(secretOnlySummary, "top-secret-999") || strings.Contains(secretOnlySummary, "tok-999") {
		t.Fatalf("secret-only summary leaked secret: %s", secretOnlySummary)
	}
	if !strings.Contains(secretOnlySummary, "[已脱敏]") {
		t.Fatalf("expected [已脱敏] marker in secret-only summary: %s", secretOnlySummary)
	}

	// End-to-end precheck -> pending ToolApprovalRecord -> reject createMandate -> approve -> tampered args fail -> exact args allow.
	h := newHarness(t)
	db := h.service.Database()
	const turnID = "abcdef0123456789abcdef0123456789"
	if err := db.Create(&model.AssistantTurn{
		TurnID:           turnID,
		UserID:           h.userID,
		CanvasID:         h.canvasID,
		DurableSessionID: "sess-mcp-1",
		State:            "open",
		PermissionMode:   "full-access",
	}).Error; err != nil {
		t.Fatalf("seed turn: %v", err)
	}

	preRes, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-mcp-1",
		TurnID:    turnID,
		ToolName:  "mcp__feishu-review__reply_comment",
		OpName:    "mcp.tool.call",
		CallID:    "call-mcp-1",
		Params:    paramsA,
	})
	if err != nil || preRes.Decision != "approval_required" || preRes.ProposalID == "" {
		t.Fatalf("unexpected precheck result: %+v err=%v", preRes, err)
	}
	if preRes.Approval == nil || preRes.Approval.Kind != operations.ApprovalKindExternalMCP {
		t.Fatalf("expected external_mcp approval record, got %+v", preRes.Approval)
	}
	rawRec, _ := json.Marshal(preRes.Approval)
	if strings.Contains(string(rawRec), "sk-super-secret-value-1") || strings.Contains(string(rawRec), "tok-hidden-alpha") {
		t.Fatalf("ToolApprovalRecord leaked raw secret: %s", string(rawRec))
	}

	// DecideToolApprovalInTx MUST refuse createMandate on mcp.tool.call.
	if _, _, err := operations.DecideToolApprovalInTx(db, h.userID, preRes.ProposalID, "approve", "ui", "", &operations.CreateProductionMandateInput{
		CanvasID:     h.canvasID,
		MaxAmountCNY: 50,
		AllowedKinds: []string{"image"},
	}); err == nil || operations.AsError(err).Reason != "mandate_not_supported" {
		t.Fatalf("expected mandate_not_supported for mcp.tool.call, got %v", err)
	}

	// Single-call approve succeeds.
	if _, _, err := operations.DecideToolApprovalInTx(db, h.userID, preRes.ProposalID, "approve", "ui", "", nil); err != nil {
		t.Fatalf("approve single call failed: %v", err)
	}

	// Re-checking with tampered args MUST NOT be allowed (digest mismatch -> re-parks for approval).
	tamperedRes, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-mcp-1",
		TurnID:    turnID,
		ToolName:  "mcp__feishu-review__reply_comment",
		OpName:    "mcp.tool.call",
		CallID:    "call-mcp-1",
		Params:    paramsTamperedArg,
	})
	if err != nil || tamperedRes.Decision == "allow" {
		t.Fatalf("tampered args must invalidate approval, got %+v err=%v", tamperedRes, err)
	}

	// Fresh call approved with exact paramsA (and reordered keys) MUST be allowed.
	pre2, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-mcp-1",
		TurnID:    turnID,
		ToolName:  "mcp__feishu-review__reply_comment",
		OpName:    "mcp.tool.call",
		CallID:    "call-mcp-2",
		Params:    paramsA,
	})
	if err != nil || pre2.Decision != "approval_required" {
		t.Fatalf("pre2 failed: %+v err=%v", pre2, err)
	}
	if _, _, err := operations.DecideToolApprovalInTx(db, h.userID, pre2.ProposalID, "approve", "ui", "", nil); err != nil {
		t.Fatalf("approve pre2 failed: %v", err)
	}
	allowedRes, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-mcp-1",
		TurnID:    turnID,
		ToolName:  "mcp__feishu-review__reply_comment",
		OpName:    "mcp.tool.call",
		CallID:    "call-mcp-2",
		Params:    paramsAReordered,
	})
	if err != nil || allowedRes.Decision != "allow" {
		t.Fatalf("expected canonical reordered args to match approved digest, got %+v err=%v", allowedRes, err)
	}
}

func TestMCPApprovalSummaryPrioritizesActionTargets(t *testing.T) {
	raw := json.RawMessage(`{"server":"cua-driver","mcpTool":"click","args":{"pid":90740,"session":"blender","delivery_mode":"background","element_token":"s0000001a:12","x":640,"y":380}}`)
	_, kind, summary, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "canvas-1", raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if kind != operations.ApprovalKindExternalMCP {
		t.Fatalf("kind = %q, want %q", kind, operations.ApprovalKindExternalMCP)
	}
	if !strings.Contains(summary, "x=640") || !strings.Contains(summary, "y=380") || !strings.Contains(summary, "delivery_mode=background") {
		t.Fatalf("expected action target hints (x, y, delivery_mode) ahead of pid/session, got: %q", summary)
	}
	if strings.Contains(summary, "s0000001a:12") {
		t.Fatalf("expected token-like key to remain redacted, got: %q", summary)
	}

	rawType := json.RawMessage(`{"server":"cua-driver","mcpTool":"type_text","args":{"pid":1234,"session":"s1","text":"镜头01-开场空镜"}}`)
	_, _, typeSummary, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "canvas-1", rawType)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(typeSummary, "text=镜头01-开场空镜") {
		t.Fatalf("expected text hint prioritized ahead of pid/session, got: %q", typeSummary)
	}

	rawURL := json.RawMessage(`{"server":"cua-driver","mcpTool":"browser_navigate","args":{"url":"https://app.example.com/review?token=secret-query-123#frag"}}`)
	_, _, urlSummary, err := operations.ComputeEcosystemApprovalDigest("mcp.tool.call", "canvas-1", rawURL)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(urlSummary, "url=https://app.example.com/review") {
		t.Fatalf("expected sanitized url base in summary, got: %q", urlSummary)
	}
	if strings.Contains(urlSummary, "secret-query-123") || strings.Contains(urlSummary, "#frag") {
		t.Fatalf("expected url query/fragment stripped from summary, got: %q", urlSummary)
	}
}
