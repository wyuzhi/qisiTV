package editing

import (
	"strings"
	"testing"
)

func TestWrapSubtitleTextBreaksAtChinesePunctuationOnPortrait(t *testing.T) {
	style := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "cinema-yellow"})
	got := wrapSubtitleText("雨下了一整夜，第三杯拿铁凉透之前，", 720, 1280, style)
	want := "雨下了一整夜，\n第三杯拿铁凉透之前，"
	if got != want {
		t.Fatalf("portrait CJK wrap = %q, want %q", got, want)
	}
}

func TestWrapSubtitleTextAvoidsLineStartPunctuationAndPreservesNewlines(t *testing.T) {
	style := ResolveSubtitleStyle(nil)
	got := wrapSubtitleText("第一行。\n这是一段故意没有任何标点符号的超长连续中文测试句子用来验证硬换行。", 720, 1280, style)
	lines := strings.Split(got, "\n")
	if len(lines) < 3 {
		t.Fatalf("expected wrapped lines, got %q", got)
	}
	if lines[0] != "第一行。" {
		t.Fatalf("explicit newline not preserved: %q", lines[0])
	}
	for i, line := range lines {
		runes := []rune(line)
		if len(runes) > 0 && isNoLineStartPunctuation(runes[0]) {
			t.Fatalf("line %d starts with forbidden punctuation: %q", i, line)
		}
	}
}

func TestWrapSubtitleTextBalancesTwoLineChineseWithoutOrphanTail(t *testing.T) {
	style := ResolveSubtitleStyle(&SubtitleStyleOptions{Preset: "cinema-yellow"})
	got := wrapSubtitleText("三年前的账上早就有你的名字。", 496, 864, style)
	lines := strings.Split(got, "\n")
	if len(lines) != 2 {
		t.Fatalf("expected balanced 2 lines, got %q", got)
	}
	if len([]rune(lines[1])) < 4 {
		t.Fatalf("orphan tail detected in %q (line2=%q)", got, lines[1])
	}
}

func TestWrapSubtitleTextAvoidsSingleCharBeforeClauseComma(t *testing.T) {
	style := ResolveSubtitleStyle(nil)
	got := wrapSubtitleText("暴雨夜送来一块停了十年的表，从来都不是为了修表。", 1080, 1920, style)
	lines := strings.Split(got, "\n")
	if len(lines) < 2 {
		t.Fatalf("expected wrapped lines, got %q", got)
	}
	if strings.HasPrefix(lines[1], "表，") {
		t.Fatalf("line 2 stranded a single character before comma: %q", got)
	}
}
