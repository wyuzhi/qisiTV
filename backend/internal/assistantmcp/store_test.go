package assistantmcp

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func strPtr(s string) *string        { return &s }
func boolPtr(b bool) *bool           { return &b }
func intPtr(n int) *int              { return &n }
func slicePtr(s ...string) *[]string { return &s }

func TestStoreUpsertEncryptsSecretsAndRedactsViews(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)

	httpView, err := store.Upsert(UpsertInput{
		Name:      "exa",
		Transport: "streamable-http",
		URL:       strPtr("https://mcp.exa.ai/mcp"),
		Headers: map[string]string{
			"Authorization": "Bearer secret-token-123",
			"X-App":         "BeefTV",
		},
		TimeoutSec: intPtr(45),
	})
	if err != nil {
		t.Fatalf("Upsert http failed: %v", err)
	}
	if httpView.Transport != "http" || !httpView.Enabled || httpView.TimeoutSec != 45 {
		t.Fatalf("unexpected http view: %+v", httpView)
	}
	if len(httpView.HeaderKeys) != 2 || httpView.HeaderKeys[0] != "Authorization" || httpView.HeaderKeys[1] != "X-App" {
		t.Fatalf("unexpected header keys: %+v", httpView.HeaderKeys)
	}

	stdioView, err := store.Upsert(UpsertInput{
		Name:      "local-fs",
		Transport: "stdio",
		Enabled:   boolPtr(false),
		Command:   strPtr("npx"),
		Args:      slicePtr("-y", "@modelcontextprotocol/server-filesystem", "."),
		Env: map[string]string{
			"API_TOKEN": "top-secret-env",
			"LOG_LEVEL": "info",
		},
	})
	if err != nil {
		t.Fatalf("Upsert stdio failed: %v", err)
	}
	if stdioView.Transport != "stdio" || stdioView.Enabled {
		t.Fatalf("unexpected stdio view: %+v", stdioView)
	}

	// File permissions and on-disk encryption check.
	filePath := filepath.Join(dir, configFileName)
	info, err := os.Stat(filePath)
	if err != nil {
		t.Fatalf("Stat failed: %v", err)
	}
	if info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("expected 0600 mode, got %o", info.Mode().Perm())
	}
	rawDisk, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if strings.Contains(string(rawDisk), "secret-token-123") || strings.Contains(string(rawDisk), "top-secret-env") {
		t.Fatalf("plaintext secret leaked to disk: %s", string(rawDisk))
	}

	// Runtime view returns only enabled servers with decrypted secrets.
	enabled, fp1, err := store.ListEnabledRuntime()
	if err != nil {
		t.Fatalf("ListEnabledRuntime failed: %v", err)
	}
	if len(enabled) != 1 || enabled[0].Name != "exa" || enabled[0].Headers["Authorization"] != "Bearer secret-token-123" {
		t.Fatalf("unexpected enabled runtime: %+v", enabled)
	}

	// Updating timeout without resending headers preserves existing secrets; removeHeaders deletes specific keys.
	updated, err := store.Upsert(UpsertInput{
		Name:          "exa",
		TimeoutSec:    intPtr(60),
		RemoveHeaders: []string{"X-App"},
	})
	if err != nil {
		t.Fatalf("Update failed: %v", err)
	}
	if len(updated.HeaderKeys) != 1 || updated.HeaderKeys[0] != "Authorization" {
		t.Fatalf("expected Authorization kept and X-App removed, got %+v", updated.HeaderKeys)
	}
	enabled2, fp2, err := store.ListEnabledRuntime()
	if err != nil {
		t.Fatalf("ListEnabledRuntime after update failed: %v", err)
	}
	if enabled2[0].Headers["Authorization"] != "Bearer secret-token-123" {
		t.Fatalf("secret was lost on partial update: %+v", enabled2[0].Headers)
	}
	if fp1 == fp2 {
		t.Fatalf("expected fingerprint to change after update")
	}

	// Delete removes the entry.
	if err := store.Delete("local-fs"); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	views, err := store.ListViews()
	if err != nil || len(views) != 1 || views[0].Name != "exa" {
		t.Fatalf("unexpected views after delete: %+v, err=%v", views, err)
	}
}

func TestStoreDescriptionApprovalPolicyAndFingerprint(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)

	// Default approvalPolicy is ask_writes when omitted.
	view, err := store.Upsert(UpsertInput{
		Name:        "feishu-review",
		Description: strPtr("  飞书审片文档与多维表格  "),
		Transport:   "stdio",
		Command:     strPtr("npx"),
		Args:        slicePtr("-y", "@larksuiteoapi/lark-mcp", "mcp"),
	})
	if err != nil {
		t.Fatalf("Upsert failed: %v", err)
	}
	if view.Description != "飞书审片文档与多维表格" {
		t.Fatalf("expected trimmed description, got %q", view.Description)
	}
	if view.ApprovalPolicy != ApprovalPolicyAskWrites {
		t.Fatalf("expected default approvalPolicy=%q, got %q", ApprovalPolicyAskWrites, view.ApprovalPolicy)
	}

	enabled1, fp1, err := store.ListEnabledRuntime()
	if err != nil || len(enabled1) != 1 {
		t.Fatalf("ListEnabledRuntime failed: %v, len=%d", err, len(enabled1))
	}
	if enabled1[0].Description != "飞书审片文档与多维表格" || enabled1[0].ApprovalPolicy != ApprovalPolicyAskWrites {
		t.Fatalf("unexpected runtime config: %+v", enabled1[0])
	}

	// Changing description changes fingerprint and preserves approvalPolicy.
	view2, err := store.Upsert(UpsertInput{
		Name:        "feishu-review",
		Description: strPtr("团队审片工作流"),
	})
	if err != nil {
		t.Fatalf("Update description failed: %v", err)
	}
	if view2.ApprovalPolicy != ApprovalPolicyAskWrites || view2.Description != "团队审片工作流" {
		t.Fatalf("unexpected view after description update: %+v", view2)
	}
	_, fp2, err := store.ListEnabledRuntime()
	if err != nil || fp2 == fp1 {
		t.Fatalf("expected fingerprint to change after description update: fp1=%s fp2=%s err=%v", fp1, fp2, err)
	}

	// Changing approvalPolicy changes fingerprint and preserves description.
	view3, err := store.Upsert(UpsertInput{
		Name:           "feishu-review",
		ApprovalPolicy: strPtr("ask_all"),
	})
	if err != nil {
		t.Fatalf("Update approvalPolicy failed: %v", err)
	}
	if view3.ApprovalPolicy != ApprovalPolicyAskAll || view3.Description != "团队审片工作流" {
		t.Fatalf("unexpected view after policy update: %+v", view3)
	}
	enabled3, fp3, err := store.ListEnabledRuntime()
	if err != nil || fp3 == fp2 || enabled3[0].ApprovalPolicy != ApprovalPolicyAskAll {
		t.Fatalf("expected fingerprint and runtime policy update: fp2=%s fp3=%s enabled=%+v err=%v", fp2, fp3, enabled3, err)
	}

	// Updating readOnlyTools deduplicates, sorts, changes fingerprint, and is preserved across toggle.
	viewRO, err := store.Upsert(UpsertInput{
		Name:          "feishu-review",
		ReadOnlyTools: slicePtr("drive_v1_fileComment_list", "docx_v1_document_rawContent", "drive_v1_fileComment_list"),
	})
	if err != nil {
		t.Fatalf("Update readOnlyTools failed: %v", err)
	}
	if len(viewRO.ReadOnlyTools) != 2 || viewRO.ReadOnlyTools[0] != "docx_v1_document_rawContent" || viewRO.ReadOnlyTools[1] != "drive_v1_fileComment_list" {
		t.Fatalf("expected deduplicated sorted readOnlyTools, got %+v", viewRO.ReadOnlyTools)
	}
	enabledRO, fpRO, err := store.ListEnabledRuntime()
	if err != nil || fpRO == fp3 || len(enabledRO[0].ReadOnlyTools) != 2 {
		t.Fatalf("expected runtime readOnlyTools and fingerprint change: fp3=%s fpRO=%s enabled=%+v err=%v", fp3, fpRO, enabledRO, err)
	}

	// Partial toggle preserves description, approvalPolicy, and readOnlyTools.
	view4, err := store.Upsert(UpsertInput{
		Name:    "feishu-review",
		Enabled: boolPtr(false),
	})
	if err != nil {
		t.Fatalf("Toggle failed: %v", err)
	}
	if view4.ApprovalPolicy != ApprovalPolicyAskAll || view4.Description != "团队审片工作流" || len(view4.ReadOnlyTools) != 2 {
		t.Fatalf("toggle lost description/policy/readOnlyTools: %+v", view4)
	}

	// Legacy file without approvalPolicy normalizes to ask_writes on load.
	legacyJSON := `{"version":1,"servers":[{"name":"legacy","transport":"stdio","enabled":true,"command":"node","args":["a.js"]}]}`
	if err := os.WriteFile(filepath.Join(dir, configFileName), []byte(legacyJSON), 0o600); err != nil {
		t.Fatalf("write legacy file: %v", err)
	}
	legacyViews, err := store.ListViews()
	if err != nil || len(legacyViews) != 1 || legacyViews[0].ApprovalPolicy != ApprovalPolicyAskWrites {
		t.Fatalf("expected legacy view policy ask_writes, got %+v err=%v", legacyViews, err)
	}
	legacyRt, _, err := store.ListEnabledRuntime()
	if err != nil || len(legacyRt) != 1 || legacyRt[0].ApprovalPolicy != ApprovalPolicyAskWrites {
		t.Fatalf("expected legacy runtime policy ask_writes, got %+v err=%v", legacyRt, err)
	}
}

func TestValidateRejectsUnsafeConfigs(t *testing.T) {
	cases := []ServerConfig{
		{Name: "bad name!", Transport: "http", URL: "https://example.com/mcp"},
		{Name: "metadata", Transport: "http", URL: "http://169.254.169.254/latest/meta-data"},
		{Name: "legacy-sse", Transport: "sse", URL: "https://example.com/sse"},
		{Name: "userinfo", Transport: "http", URL: "https://user:pass@example.com/mcp"},
		{Name: "empty-cmd", Transport: "stdio", Command: ""},
		{Name: "reserved-env", Transport: "stdio", Command: "node", Env: map[string]string{"BEEFTV_AGENT_HOST_TOKEN": "leak"}},
		{Name: "non-ascii-header", Transport: "http", URL: "https://example.com/mcp", Headers: map[string]string{"X-Title": "牛肉"}},
		{Name: "host-override", Transport: "http", URL: "https://example.com/mcp", Headers: map[string]string{"Host": "evil.com"}},
		{Name: "bad-policy", Transport: "http", URL: "https://example.com/mcp", ApprovalPolicy: "allow_everything"},
		{Name: "ctrl-desc", Transport: "http", URL: "https://example.com/mcp", Description: "line1\nline2"},
		{Name: "long-desc", Transport: "http", URL: "https://example.com/mcp", Description: strings.Repeat("文", 241)},
		{Name: "empty-ro-tool", Transport: "http", URL: "https://example.com/mcp", ReadOnlyTools: []string{"  "}},
		{Name: "space-ro-tool", Transport: "http", URL: "https://example.com/mcp", ReadOnlyTools: []string{"bad tool"}},
	}
	for _, tc := range cases {
		cfg := tc
		if err := ValidateServerConfig(&cfg); err == nil {
			t.Fatalf("expected ValidateServerConfig(%q) to fail", tc.Name)
		}
	}
}
