package transcription

import (
	"math"
	"strings"
	"unicode"
)

const (
	wordMatchToleranceMs   = 200
	wordSplitPauseMs       = 700
	wordSentencePauseMs    = 350
	wordSynthesizePauseMs  = 600
	wordSynthesizeMaxRunes = 28
	minWordCoverageRatio   = 0.5
)

func normalizeWhisperWords(raw []whisperWord, limit int) []TranscriptWord {
	if len(raw) == 0 || limit <= 0 {
		return nil
	}
	capLen := min(len(raw), limit)
	out := make([]TranscriptWord, 0, capLen)
	for _, item := range raw {
		if len(out) >= limit {
			break
		}
		token := strings.TrimSpace(item.Word)
		if token == "" || math.IsNaN(item.Start) || math.IsInf(item.Start, 0) || math.IsNaN(item.End) || math.IsInf(item.End, 0) {
			continue
		}
		startMs := max(int64(0), int64(math.Round(item.Start*1000)))
		endMs := max(startMs, int64(math.Round(item.End*1000)))
		out = append(out, TranscriptWord{
			Word:    token,
			StartMs: startMs,
			EndMs:   endMs,
		})
	}
	return out
}

type parsedWhisperSegment struct {
	seg   Segment
	words []TranscriptWord
}

func alignSegmentsWithWords(rawSegments []whisperSegment, topLevelWords []TranscriptWord) []Segment {
	if len(rawSegments) == 0 {
		return synthesizeSegmentsFromWords(topLevelWords)
	}
	parsed := make([]parsedWhisperSegment, 0, len(rawSegments))
	for _, raw := range rawSegments {
		text := strings.TrimSpace(raw.Text)
		if text == "" {
			continue
		}
		parsed = append(parsed, parsedWhisperSegment{
			seg: Segment{
				StartMs: max(int64(0), int64(math.Round(raw.Start*1000))),
				EndMs:   max(int64(0), int64(math.Round(raw.End*1000))),
				Text:    text,
			},
			words: normalizeWhisperWords(raw.Words, maxTranscriptWords),
		})
	}
	if len(parsed) == 0 {
		return synthesizeSegmentsFromWords(topLevelWords)
	}

	out := make([]Segment, 0, len(parsed))
	wordCursor := 0
	for i, item := range parsed {
		hasNext := i+1 < len(parsed)
		var nextStartMs int64
		if hasNext {
			nextStartMs = parsed[i+1].seg.StartMs
		}
		matched := item.words
		nextCursor := wordCursor
		if len(matched) == 0 && len(topLevelWords) > 0 {
			matched, nextCursor = consumeSegmentWords(item.seg, hasNext, nextStartMs, topLevelWords, wordCursor)
		}
		if refined := refineSegmentFromWords(item.seg, matched); len(refined) > 0 {
			wordCursor = nextCursor
			out = append(out, refined...)
			continue
		}
		out = append(out, item.seg)
	}
	return out
}

func consumeSegmentWords(seg Segment, hasNext bool, nextStartMs int64, words []TranscriptWord, cursor int) ([]TranscriptWord, int) {
	if cursor >= len(words) || seg.EndMs <= seg.StartMs {
		return nil, cursor
	}
	// Skip words that finished well before this segment started.
	startIdx := cursor
	for startIdx < len(words) && words[startIdx].EndMs+wordMatchToleranceMs < seg.StartMs {
		startIdx++
	}
	upperBoundMs := seg.EndMs + wordMatchToleranceMs
	if hasNext {
		boundary := seg.EndMs
		if nextStartMs > seg.EndMs {
			boundary = (seg.EndMs + nextStartMs) / 2
		} else if nextStartMs > seg.StartMs {
			boundary = nextStartMs
		}
		if boundary < upperBoundMs {
			upperBoundMs = boundary
		}
	}

	segNorm := normalizedAlphaNumRunes(seg.Text)
	segPos := 0
	endIdx := startIdx
	for endIdx < len(words) {
		w := words[endIdx]
		mid := (w.StartMs + w.EndMs) / 2
		if mid > upperBoundMs || w.StartMs > upperBoundMs {
			break
		}
		if hasNext && w.StartMs >= nextStartMs {
			// Do not steal words starting at or after the next segment boundary.
			// Allow a zero-duration seam word only when seg still needs its text.
			if w.EndMs > nextStartMs || len(segNorm) == 0 || segPos >= len(segNorm) {
				break
			}
			wNorm := normalizedAlphaNumRunes(w.Word)
			if len(wNorm) == 0 {
				break
			}
			if nextPos, ok := advanceSegmentRunes(segNorm, segPos, wNorm); !ok {
				break
			} else {
				segPos = nextPos
				endIdx++
				continue
			}
		}

		wNorm := normalizedAlphaNumRunes(w.Word)
		if len(segNorm) > 0 && segPos >= len(segNorm) {
			// Segment text is already completely covered; allow only matching trailing punctuation.
			if len(wNorm) == 0 && strings.Contains(seg.Text, w.Word) {
				endIdx++
				continue
			}
			break
		}
		if len(wNorm) > 0 && len(segNorm) > 0 {
			if nextPos, ok := advanceSegmentRunes(segNorm, segPos, wNorm); ok {
				segPos = nextPos
			}
		}
		endIdx++
	}
	if endIdx <= startIdx {
		return nil, cursor
	}
	return words[startIdx:endIdx], endIdx
}

// advanceSegmentRunes matches a word's normalized runes against segNorm starting
// near segPos with bounded lookahead so an unmatched word cannot skip the rest of the segment.
func advanceSegmentRunes(segNorm []rune, segPos int, wordNorm []rune) (int, bool) {
	if len(wordNorm) == 0 || segPos >= len(segNorm) {
		return segPos, false
	}
	firstLimit := min(len(segNorm), segPos+max(2, len(wordNorm)+1))
	start := -1
	for i := segPos; i < firstLimit; i++ {
		if segNorm[i] == wordNorm[0] {
			start = i
			break
		}
	}
	if start < 0 {
		return segPos, false
	}
	pos := start + 1
	matched := 1
	for _, r := range wordNorm[1:] {
		limit := min(len(segNorm), pos+2)
		found := -1
		for j := pos; j < limit; j++ {
			if segNorm[j] == r {
				found = j
				break
			}
		}
		if found >= 0 {
			pos = found + 1
			matched++
		}
	}
	if matched*2 < len(wordNorm) {
		return segPos, false
	}
	return pos, true
}

func refineSegmentFromWords(seg Segment, words []TranscriptWord) []Segment {
	if len(words) == 0 {
		return nil
	}
	firstStart := words[0].StartMs
	lastEnd := words[len(words)-1].EndMs
	if lastEnd <= firstStart {
		return nil
	}
	if !wordsCoverSegment(seg.Text, words) {
		return nil
	}
	groups := splitWordsBySpeechPauses(words)
	if len(groups) <= 1 {
		return []Segment{{
			StartMs: firstStart,
			EndMs:   lastEnd,
			Text:    seg.Text,
		}}
	}
	out := make([]Segment, 0, len(groups))
	for i, group := range groups {
		groupText := joinTranscriptWords(group)
		if groupText == "" {
			continue
		}
		gStart := group[0].StartMs
		gEnd := group[len(group)-1].EndMs
		if gEnd <= gStart {
			fallbackEnd := gStart + 100
			if i+1 < len(groups) && groups[i+1][0].StartMs > gStart && fallbackEnd > groups[i+1][0].StartMs {
				fallbackEnd = groups[i+1][0].StartMs
			}
			if seg.EndMs > gStart && fallbackEnd > seg.EndMs {
				fallbackEnd = seg.EndMs
			}
			gEnd = fallbackEnd
		}
		out = append(out, Segment{
			StartMs: gStart,
			EndMs:   gEnd,
			Text:    groupText,
		})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func splitWordsBySpeechPauses(words []TranscriptWord) [][]TranscriptWord {
	if len(words) <= 1 {
		return [][]TranscriptWord{words}
	}
	groups := make([][]TranscriptWord, 0, 2)
	start := 0
	for i := 1; i < len(words); i++ {
		gap := words[i].StartMs - words[i-1].EndMs
		endsSentence := endsWithSentencePunctuation(words[i-1].Word)
		if gap >= wordSplitPauseMs || (endsSentence && gap >= wordSentencePauseMs) {
			groups = append(groups, words[start:i])
			start = i
		}
	}
	groups = append(groups, words[start:])
	return groups
}

func synthesizeSegmentsFromWords(words []TranscriptWord) []Segment {
	if len(words) == 0 {
		return nil
	}
	var out []Segment
	start := 0
	runes := 0
	flush := func(end int) {
		if end <= start {
			return
		}
		group := words[start:end]
		text := joinTranscriptWords(group)
		if text == "" {
			return
		}
		s := group[0].StartMs
		e := group[len(group)-1].EndMs
		if e <= s {
			e = s + 100
		}
		out = append(out, Segment{StartMs: s, EndMs: e, Text: text})
	}
	for i, w := range words {
		if i > start {
			gap := w.StartMs - words[i-1].EndMs
			prevEndedSentence := endsWithSentencePunctuation(words[i-1].Word)
			if gap >= wordSynthesizePauseMs || prevEndedSentence || runes >= wordSynthesizeMaxRunes {
				flush(i)
				start = i
				runes = 0
			}
		}
		runes += len([]rune(w.Word))
	}
	flush(len(words))
	return out
}

func wordsCoverSegment(segText string, words []TranscriptWord) bool {
	segNorm := normalizedAlphaNumRunes(segText)
	if len(segNorm) == 0 {
		return false
	}
	var b strings.Builder
	for _, w := range words {
		b.WriteString(w.Word)
	}
	wordsNorm := normalizedAlphaNumRunes(b.String())
	if len(wordsNorm) == 0 {
		return false
	}
	// Count ordered subsequence matches without advancing wi on unmatched characters.
	matched := 0
	wi := 0
	for _, r := range segNorm {
		j := wi
		for j < len(wordsNorm) && wordsNorm[j] != r {
			j++
		}
		if j < len(wordsNorm) {
			matched++
			wi = j + 1
		}
	}
	return float64(matched)/float64(len(segNorm)) >= minWordCoverageRatio
}

func normalizedAlphaNumRunes(s string) []rune {
	out := make([]rune, 0, len(s))
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			out = append(out, r)
		}
	}
	return out
}

func endsWithSentencePunctuation(word string) bool {
	trimmed := strings.TrimSpace(word)
	if trimmed == "" {
		return false
	}
	runes := []rune(trimmed)
	switch runes[len(runes)-1] {
	case '。', '！', '？', '!', '?', '.':
		return true
	default:
		return false
	}
}

func joinTranscriptWords(words []TranscriptWord) string {
	var b strings.Builder
	var prevPrev, prevLast rune
	for _, w := range words {
		token := strings.TrimSpace(w.Word)
		if token == "" {
			continue
		}
		tokenRunes := []rune(token)
		first := tokenRunes[0]
		if b.Len() > 0 && needsWordSpace(prevPrev, prevLast, first) {
			b.WriteByte(' ')
		}
		b.WriteString(token)
		if len(tokenRunes) >= 2 {
			prevPrev = tokenRunes[len(tokenRunes)-2]
		} else {
			prevPrev = prevLast
		}
		prevLast = tokenRunes[len(tokenRunes)-1]
	}
	return strings.TrimSpace(b.String())
}

func needsWordSpace(prevPrev, prev, next rune) bool {
	if isCJK(prev) || isCJK(next) {
		return false
	}
	switch next {
	case '(', '[', '{', '“', '‘':
		return unicode.IsLetter(prev) || unicode.IsNumber(prev)
	}
	if unicode.IsPunct(next) {
		return false
	}
	switch prev {
	case '\'', '’', '-', '(', '[', '{', '"', '“', '‘', '/':
		return false
	case '.':
		if unicode.IsNumber(prevPrev) && unicode.IsNumber(next) {
			return false
		}
	}
	return (unicode.IsLetter(prev) || unicode.IsNumber(prev) || unicode.IsPunct(prev)) &&
		(unicode.IsLetter(next) || unicode.IsNumber(next))
}

func isCJK(r rune) bool {
	return unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r)
}
