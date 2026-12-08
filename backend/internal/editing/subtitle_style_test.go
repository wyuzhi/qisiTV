package editing

import (
	"strings"
	"testing"
)

func TestResolveSubtitleStyleDefaultsAndPresets(t *testing.T) {
	def := ResolveSubtitleStyle(nil)
	if def.Preset != "classic-white" || def.Position != "bottom" || def.Scale != "md" || def.ASSAlignment != 2 || def.StrokeFactor < 1.4 || def.ShadowAlpha <= 0 || def.ASSShadow <= 0 {
		t.Fatalf("unexpected default subtitle style: %+v", def)
	}

	unknown := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "invalid", Position: "left", Scale: "xxl"})
	if unknown.Preset != "classic-white" || unknown.Position != "bottom" || unknown.Scale != "md" {
		t.Fatalf("unknown options must fall back safely: %+v", unknown)
	}

	yellow := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "cinema-yellow", Position: "top", Scale: "lg"})
	if yellow.ASSAlignment != 8 || yellow.FontScale != 1.2 || yellow.ASSPrimaryColour != "&H004DD8FF" || yellow.ShadowAlpha != 0 || yellow.ASSShadow != 0 {
		t.Fatalf("unexpected cinema-yellow style: %+v", yellow)
	}

	box := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "dark-box", Position: "center", Scale: "sm"})
	if box.ASSBorderStyle != 3 || box.BoxAlpha <= 0 || box.ASSAlignment != 5 || box.FontScale != 0.84 || box.ShadowAlpha != 0 || box.ASSShadow != 0 {
		t.Fatalf("unexpected dark-box style: %+v", box)
	}

	orange := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "warm-orange"})
	if orange.ShadowAlpha != 0 || orange.ASSShadow != 0 || orange.StrokeFactor != 1.35 {
		t.Fatalf("unexpected warm-orange style: %+v", orange)
	}

	shadow := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "minimal-shadow"})
	if shadow.ShadowAlpha <= 0 || shadow.ASSShadow <= 0 {
		t.Fatalf("unexpected minimal-shadow style: %+v", shadow)
	}
}

func TestCompileAndBuildFFmpegArgsPropagatesSubtitleStyle(t *testing.T) {
	burn := true
	project := Project{
		Version: ProjectVersion,
		Tracks: []Track{
			{ID: "v1", Kind: KindVideo},
			{ID: "s1", Kind: KindSubtitle},
		},
		Clips: []Clip{
			{ID: "c1", Kind: KindVideo, NodeID: "n1", TrackID: "v1", StartMs: 0, DurationMs: 2000, Volume: 1},
			{ID: "sub1", Kind: KindSubtitle, NodeID: "n1", TrackID: "s1", StartMs: 0, DurationMs: 1500, Text: "字幕样式测试"},
		},
		DurationMs: 2000,
		Output: &Options{
			Width:         1280,
			Height:        720,
			FPS:           30,
			BurnSubtitles: &burn,
			SubtitleStyle: &SubtitleStyleOptions{Preset: "dark-box", Position: "center", Scale: "lg"},
		},
	}
	plan, err := Compile(project, []SourceMeta{{ID: "n1", Kind: KindVideo, DurationMs: 3000}}, Options{})
	if err != nil {
		t.Fatalf("Compile failed: %v", err)
	}
	if plan.Output.SubtitleStyle == nil || plan.Output.SubtitleStyle.Preset != "dark-box" || plan.Output.SubtitleStyle.Position != "center" || plan.Output.SubtitleStyle.Scale != "lg" {
		t.Fatalf("plan did not preserve subtitleStyle: %+v", plan.Output.SubtitleStyle)
	}
	args := BuildFFmpegArgs(*plan, map[string]string{"n1": "in.mp4"}, "out.mp4")
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "BorderStyle=3") || !strings.Contains(joined, "Alignment=5") {
		t.Fatalf("expected libass force_style to carry BorderStyle=3 and Alignment=5, got: %s", joined)
	}
}
