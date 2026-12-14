package assistantpersonalization

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstructionsRoundTripAndClear(t *testing.T) {
	dir := t.TempDir()
	svc := NewService(dir)

	snap, err := svc.Get()
	if err != nil {
		t.Fatalf("Get empty err = %v", err)
	}
	if snap.Instructions != "" || len(snap.Prompts) != 0 {
		t.Fatalf("expected empty snapshot, got %+v", snap)
	}

	snap, err = svc.SaveInstructions("默认使用 16:9 宽银幕构图。\r\n保持镜头简洁。")
	if err != nil {
		t.Fatalf("SaveInstructions err = %v", err)
	}
	if snap.Instructions != "默认使用 16:9 宽银幕构图。\n保持镜头简洁。" {
		t.Fatalf("unexpected saved instructions: %q", snap.Instructions)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "assistant", "AGENTS.md"))
	if err != nil {
		t.Fatalf("expected AGENTS.md on disk: %v", err)
	}
	if string(raw) != "默认使用 16:9 宽银幕构图。\n保持镜头简洁。" {
		t.Fatalf("unexpected file contents: %q", string(raw))
	}

	snap, err = svc.SaveInstructions("   \n  ")
	if err != nil {
		t.Fatalf("clear instructions err = %v", err)
	}
	if snap.Instructions != "" {
		t.Fatalf("expected empty instructions after clear, got %q", snap.Instructions)
	}
	if _, statErr := os.Stat(filepath.Join(dir, "assistant", "AGENTS.md")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected AGENTS.md removed, stat err = %v", statErr)
	}
}

func TestInstructionsRejectOversizeWriteAndSymlinkWithoutHidingPrompts(t *testing.T) {
	dir := t.TempDir()
	svc := NewService(dir)

	oversize := strings.Repeat("a", MaxInstructionsBytes+1)
	if _, err := svc.SaveInstructions(oversize); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected ErrValidation for oversize payload, got %v", err)
	}

	// Create a valid prompt first so we can verify symlinked AGENTS.md does not hide prompts.
	if _, err := svc.SavePrompt("keepme", "保留", "内容 $1", false); err != nil {
		t.Fatalf("SavePrompt err = %v", err)
	}

	// Manually drop an oversized AGENTS.md: Get reports truncated, SaveInstructions refuses silent truncation overwrite.
	agentsPath := filepath.Join(dir, "assistant", "AGENTS.md")
	if err := os.WriteFile(agentsPath, []byte(strings.Repeat("x", MaxInstructionsBytes+200)), 0o600); err != nil {
		t.Fatal(err)
	}
	snap, err := svc.Get()
	if err != nil || !snap.InstructionsTruncated || len(snap.Prompts) != 1 {
		t.Fatalf("expected truncated snapshot with intact prompt, got snap=%+v err=%v", snap, err)
	}
	if _, err := svc.SaveInstructions("shorter"); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict when saving over oversized AGENTS.md, got %v", err)
	}

	// Symlink at AGENTS.md: Get surfaces InstructionsError while preserving prompts; SaveInstructions rejects symlink.
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(agentsPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, agentsPath); err != nil {
		t.Skipf("symlink unsupported in environment: %v", err)
	}
	snap, err = svc.Get()
	if err != nil {
		t.Fatalf("expected Get to tolerate symlink AGENTS.md without failing prompts, got err=%v", err)
	}
	if snap.Instructions != "" || snap.InstructionsError == "" || len(snap.Prompts) != 1 {
		t.Fatalf("expected InstructionsError with prompts intact, got %+v", snap)
	}
	if _, err := svc.SaveInstructions("safe"); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected SaveInstructions to reject symlink AGENTS.md, got %v", err)
	}
}

func TestPromptTemplatesCRUDConflictCaseVariantsAndOversizeProtection(t *testing.T) {
	dir := t.TempDir()
	svc := NewService(dir)

	snap, err := svc.SavePrompt("storyboard", "生成分镜脚本", "围绕 $1 输出 6 镜头分镜表，风格：$ARGUMENTS", false)
	if err != nil {
		t.Fatalf("SavePrompt err = %v", err)
	}
	if len(snap.Prompts) != 1 || snap.Prompts[0].Name != "storyboard" || snap.Prompts[0].Description != "生成分镜脚本" {
		t.Fatalf("unexpected prompts after save: %+v", snap.Prompts)
	}

	// Duplicate creation with overwrite=false must return ErrConflict.
	if _, err := svc.SavePrompt("storyboard", "重名", "覆盖内容", false); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on duplicate create, got %v", err)
	}

	// Manual uppercase .MD file can be listed, updated cleanly (without pre-deleting on validation failure), and deleted.
	promptsDir := filepath.Join(dir, "assistant", "prompts")
	upperFile := filepath.Join(promptsDir, "ReviewCut.MD")
	if err := os.WriteFile(upperFile, []byte("检查当前时间线 $1 的节奏。"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Oversized validation failure must NOT delete existing ReviewCut.MD.
	if _, err := svc.SavePrompt("reviewcut", "说明", strings.Repeat("b", MaxPromptBodyBytes+10), true); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected ErrValidation for oversized update, got %v", err)
	}
	if _, err := os.Stat(upperFile); err != nil {
		t.Fatalf("expected ReviewCut.MD preserved after failed validation: %v", err)
	}
	// DeletePrompt works on .MD uppercase file.
	snap, err = svc.DeletePrompt("ReviewCut")
	if err != nil {
		t.Fatalf("DeletePrompt uppercase .MD err = %v", err)
	}
	if len(snap.Prompts) != 1 || snap.Prompts[0].Name != "storyboard" {
		t.Fatalf("unexpected prompts after deleting ReviewCut.MD: %+v", snap.Prompts)
	}

	// Oversized manual prompt is flagged Truncated=true and cannot be silently overwritten from UI.
	hugePrompt := filepath.Join(promptsDir, "huge.md")
	if err := os.WriteFile(hugePrompt, []byte(strings.Repeat("z", MaxPromptFileBytes+500)), 0o600); err != nil {
		t.Fatal(err)
	}
	snap, err = svc.Get()
	if err != nil {
		t.Fatalf("Get err = %v", err)
	}
	var foundHuge *PromptTemplate
	for i := range snap.Prompts {
		if snap.Prompts[i].Name == "huge" {
			foundHuge = &snap.Prompts[i]
		}
	}
	if foundHuge == nil || !foundHuge.Truncated {
		t.Fatalf("expected huge prompt marked Truncated=true, got %+v", snap.Prompts)
	}
	if _, err := svc.SavePrompt("huge", "", "short", true); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict when overwriting oversized prompt, got %v", err)
	}

	// Reserved & traversal names rejected.
	for _, bad := range []string{"../escape", "a/b", "skill", "SKILL", "-bad", ""} {
		if _, err := svc.SavePrompt(bad, "", "hello", false); !errors.Is(err, ErrValidation) {
			t.Fatalf("expected ErrValidation for prompt name %q, got %v", bad, err)
		}
	}
}

func TestPromptTemplatesAllowUpdatingExistingItemBeyondDisplayCap(t *testing.T) {
	dir := t.TempDir()
	svc := NewService(dir)
	if _, err := svc.EnsureDir(); err != nil {
		t.Fatal(err)
	}
	promptsDir := filepath.Join(dir, "assistant", "prompts")
	// Populate 65 manual files; "zzz-last" sorts after the 64-item display cap.
	for i := 0; i < MaxPromptTemplates; i++ {
		name := fmt.Sprintf("p%02d.md", i)
		if err := os.WriteFile(filepath.Join(promptsDir, name), []byte("body"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(promptsDir, "zzz-last.md"), []byte("old body"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Updating existing zzz-last must succeed even though total >= 64.
	if _, err := svc.SavePrompt("zzz-last", "更新", "new body", true); err != nil {
		t.Fatalf("expected update of existing prompt beyond cap to succeed, got %v", err)
	}
	// Creating a brand-new 66th prompt must still be rejected by MaxPromptTemplates.
	if _, err := svc.SavePrompt("brand-new", "", "new", false); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected ErrValidation when creating past cap, got %v", err)
	}
}
