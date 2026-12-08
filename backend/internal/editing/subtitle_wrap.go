package editing

import (
	"math"
	"strings"
	"unicode"
)

func isPreferredCJKBreak(r rune) bool {
	switch r {
	case '，', '。', '！', '？', '；', '：', '、':
		return true
	default:
		return false
	}
}

func isPreferredASCIIBreak(r rune) bool {
	switch r {
	case ',', '.', '!', '?', ';', ':', ' ':
		return true
	default:
		return false
	}
}

func isNoLineStartPunctuation(r rune) bool {
	if isPreferredCJKBreak(r) {
		return true
	}
	switch r {
	case '）', '》', '」', '』', '”', ',', '.', '!', '?', ';', ':', ')':
		return true
	default:
		return false
	}
}

func subtitleRuneUnits(r rune) float64 {
	if r == ' ' || r == '\t' {
		return 0.30
	}
	if r < 128 {
		return 0.55
	}
	if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) || isNoLineStartPunctuation(r) {
		return 1.0
	}
	return 0.85
}

func subtitleRunesWidth(runes []rune) float64 {
	total := 0.0
	for _, r := range runes {
		total += subtitleRuneUnits(r)
	}
	return total
}

// wrapSubtitleText pre-wraps long subtitle lines using CJK/punctuation-aware
// break points so portrait 9:16 exports break cleanly after commas/periods
// instead of splitting Chinese phrases mid-word.
func wrapSubtitleText(text string, width, height int, style ResolvedSubtitleStyle) string {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return ""
	}
	if width <= 0 {
		width = DefaultWidth
	}
	if height <= 0 {
		height = DefaultHeight
	}
	textSize := math.Min(float64(height)/24, float64(width)/18) * style.FontScale
	marginX := max(1, int(math.Round(float64(width)*0.08)))
	lineWidth := math.Max(1, float64(width-2*marginX))
	// Reserve a slight safety margin for font kerning and outline stroke width.
	maxUnits := math.Max(4, (lineWidth/math.Max(1, textSize))*0.92)

	normalized := strings.ReplaceAll(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\r", "\n")
	paragraphs := strings.Split(normalized, "\n")
	out := make([]string, 0, len(paragraphs))
	for _, para := range paragraphs {
		runes := []rune(para)
		if len(runes) == 0 {
			out = append(out, "")
			continue
		}
		start := 0
		for start < len(runes) {
			remaining := runes[start:]
			if subtitleRunesWidth(remaining) <= maxUnits {
				out = append(out, strings.TrimRight(string(remaining), " \t"))
				break
			}
			fitEnd := start + 1
			acc := subtitleRuneUnits(runes[start])
			for fitEnd < len(runes) {
				next := acc + subtitleRuneUnits(runes[fitEnd])
				if next > maxUnits {
					break
				}
				acc = next
				fitEnd++
			}
			fitLen := fitEnd - start
			minPreferred := start + max(1, int(math.Floor(float64(fitLen)*0.35)))
			breakAt := -1
			for idx := fitEnd; idx >= minPreferred; idx-- {
				if isPreferredCJKBreak(runes[idx-1]) && (idx >= len(runes) || !isNoLineStartPunctuation(runes[idx])) {
					breakAt = idx
					break
				}
			}
			if breakAt == -1 {
				for idx := fitEnd; idx >= minPreferred; idx-- {
					if isPreferredASCIIBreak(runes[idx-1]) {
						breakAt = idx
						break
					}
				}
			}
			if breakAt == -1 {
				breakAt = fitEnd
				// Avoid leaving an awkward 1-3 char orphan tail when the remaining clause
				// fits cleanly into two balanced lines (e.g., 14-char CJK sentence -> 7 + 7).
				if fitEnd < len(runes) && subtitleRunesWidth(remaining) <= maxUnits*2 {
					tailWidth := subtitleRunesWidth(runes[fitEnd:])
					if tailWidth > 0 && tailWidth <= 3.0 {
						target := subtitleRunesWidth(remaining) / 2
						balanced := start + 1
						accBal := subtitleRuneUnits(runes[start])
						for balanced < fitEnd {
							next := accBal + subtitleRuneUnits(runes[balanced])
							if math.Abs(next-target) > math.Abs(accBal-target) {
								break
							}
							accBal = next
							balanced++
						}
						if balanced > start+1 && balanced < len(runes) && subtitleRunesWidth(runes[balanced:]) <= maxUnits {
							breakAt = balanced
						}
					}
				}
				for breakAt > start+1 && breakAt < len(runes) && isNoLineStartPunctuation(runes[breakAt]) {
					breakAt--
				}
				// Avoid stranding a single character right before a Chinese clause break (e.g. "表，").
				if breakAt > start+2 && breakAt+1 < len(runes) && isPreferredCJKBreak(runes[breakAt+1]) && !isNoLineStartPunctuation(runes[breakAt-1]) {
					breakAt--
				}
			}
			out = append(out, strings.TrimRight(string(runes[start:breakAt]), " \t"))
			start = breakAt
			for start < len(runes) && (runes[start] == ' ' || runes[start] == '\t') {
				start++
			}
		}
	}
	return strings.Join(out, "\n")
}
