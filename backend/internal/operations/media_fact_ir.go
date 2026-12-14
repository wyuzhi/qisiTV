package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
)

const (
	mediaFactIRVersion        = 1
	maxFactIRChunkMs    int64 = 15000
	minFactIRChunkMs    int64 = 4000
	maxFactIRTotalMs    int64 = 60000
	maxFactIRChunks           = 4
	maxMergedFactSFX          = 8
	defaultFactIRThresh       = 0.30
)

var chunkLocalTimeNoteRe = regexp.MustCompile(`[（(][^（）()]*\d+(?:\.\d+)?\s*[-–—~～至到]\s*\d+(?:\.\d+)?\s*(?:s|秒)?[^（）()]*[)）]`)

// MediaFactIR is the unified, model-agnostic structured audio-visual fact sheet
// extracted from a video via local FFmpeg physical measurement + Omni review.
// It is cached once and compiled deterministically for any target model or workflow
// (video reverse-prompting, storyboard breakdown, Creative Bible style DNA, or shot QA).
type MediaFactIR struct {
	Version      int                  `json:"version"`
	MediaMeta    MediaFactMeta        `json:"mediaMeta"`
	StyleDNA     MediaFactStyleDNA    `json:"styleDNA"`
	Entities     []MediaFactEntity    `json:"entities"`
	Locations    []MediaFactLocation  `json:"locations"`
	AudioFacts   MediaFactAudio       `json:"audioFacts"`
	Shots        []MediaFactShot      `json:"shots"`
	TextOverlays MediaFactTextOverlay `json:"textOverlays"`
}

type MediaFactMeta struct {
	DurationSec        float64   `json:"durationSec"`
	AnalyzedSec        float64   `json:"analyzedSec"`
	HasAudio           bool      `json:"hasAudio"`
	FFmpegSceneCutsSec []float64 `json:"ffmpegSceneCutsSec,omitempty"`
	Truncated          bool      `json:"truncated,omitempty"`
}

type MediaFactStyleDNA struct {
	VisualStyle    string `json:"visualStyle"`
	ColorPalette   string `json:"colorPalette"`
	Lighting       string `json:"lighting"`
	CameraLanguage string `json:"cameraLanguage"`
	PacingProfile  string `json:"pacingProfile"`
}

type MediaFactEntity struct {
	ID              string `json:"id"`
	Role            string `json:"role"`
	ApparentGender  string `json:"apparentGender"`
	Appearance      string `json:"appearance"`
	CostumeAndProps string `json:"costumeAndProps"`
}

type MediaFactLocation struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Details string `json:"details"`
}

type MediaFactAudio struct {
	AudioObservable         bool     `json:"audioObservable"`
	HasSpeech               bool     `json:"hasSpeech"`
	SpeechLanguage          string   `json:"speechLanguage"`
	VerbatimOrSummarySpeech string   `json:"verbatimOrSummarySpeech"`
	VoiceProfile            string   `json:"voiceProfile"`
	SFX                     []string `json:"sfx"`
	BGM                     string   `json:"bgm"`
}

type MediaFactShot struct {
	Index          int     `json:"index"`
	StartSec       float64 `json:"startSec"`
	EndSec         float64 `json:"endSec"`
	LocationID     string  `json:"locationId,omitempty"`
	ShotSize       string  `json:"shotSize"`
	CameraMovement string  `json:"cameraMovement"`
	Action         string  `json:"action"`
	VFX            string  `json:"vfx,omitempty"`
	AudioCue       string  `json:"audioCue,omitempty"`
}

type MediaFactTextOverlay struct {
	HasHardSubtitles bool   `json:"hasHardSubtitles"`
	HasWatermark     bool   `json:"hasWatermark"`
	Notes            string `json:"notes,omitempty"`
}

type mediaAnalyzeFactsArgs struct {
	CanvasID           string   `json:"canvasId"`
	NodeID             string   `json:"nodeId,omitempty"`
	AssetID            string   `json:"assetId,omitempty"`
	ResourceID         string   `json:"resourceId,omitempty"`
	ExpectedVersion    string   `json:"expectedVersion,omitempty"`
	MaxDurationSec     int      `json:"maxDurationSec,omitempty"`
	SceneThreshold     *float64 `json:"sceneThreshold,omitempty"`
	OutputMode         string   `json:"outputMode,omitempty"`
	TargetModel        string   `json:"targetModel,omitempty"`
	IncludeNegative    *bool    `json:"includeNegative,omitempty"`
	IncludeAudio       *bool    `json:"includeAudio,omitempty"`
	SeparateLocks      *bool    `json:"separateLocks,omitempty"`
	ReplacementSubject string   `json:"replacementSubject,omitempty"`
}

type mediaAnalyzeFactsResult struct {
	Source         MediaSource        `json:"source"`
	ReviewModel    string             `json:"reviewModel"`
	ChunksAnalyzed int                `json:"chunksAnalyzed"`
	FactIR         MediaFactIR        `json:"factIR"`
	Compiled       CompileFactsResult `json:"compiled"`
}

func registerMediaFactOps(r *Registry) {
	r.Register(Op{
		ID:              "media.analyze_facts",
		AssistantCanvas: true,
		ReadOnly:        true,
		ReplayUnsafe:    true,
		Scope:           ScopeCanvas,
		Summary:         "提取视频结构化媒体事实 IR（本地 FFmpeg 切点/时长测量 + 多模态 Omni ≤15s 并发视听解析，最长 60s），并按目标模型与输出形态即时编译",
		Params: json.RawMessage(`{
			"type":"object",
			"additionalProperties":false,
			"properties":{
				"canvasId":{"type":"string"},
				"nodeId":{"type":"string"},
				"assetId":{"type":"string"},
				"resourceId":{"type":"string"},
				"expectedVersion":{"type":"string"},
				"maxDurationSec":{"type":"integer","minimum":5,"maximum":60},
				"sceneThreshold":{"type":"number","minimum":0.1,"maximum":0.9},
				"outputMode":{"type":"string","enum":["video_prompt","storyboard_table","frame_and_video","style_dna","fact_json"]},
				"targetModel":{"type":"string"},
				"includeNegative":{"type":"boolean"},
				"includeAudio":{"type":"boolean"},
				"separateLocks":{"type":"boolean"},
				"replacementSubject":{"type":"string"}
			},
			"required":["canvasId"]
		}`),
		Handler: runMediaAnalyzeFacts,
	})
	registerMediaCompileFacts(r)
}

func runMediaAnalyzeFacts(ctx *Context, raw json.RawMessage) (any, error) {
	var args mediaAnalyzeFactsArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" {
		return nil, InvalidArg("invalid_media_target", "请指定 canvasId 和目标视频节点或资源")
	}
	reviewer, ok := ctx.Domain.(MediaReviewer)
	if !ok {
		return nil, Unsupported("media_review_unavailable", "当前工作区未配置支持视频理解的多模态模型")
	}

	// Step 1: Probe authoritative media version, duration, and audio presence via media.overview.
	overviewParams, _ := json.Marshal(mediaArgs{
		CanvasID:   args.CanvasID,
		NodeID:     args.NodeID,
		AssetID:    args.AssetID,
		ResourceID: args.ResourceID,
	})
	overviewVal, err := runMedia(ctx, "media.overview", overviewParams)
	if err != nil {
		return nil, err
	}
	overview := overviewVal.(MediaResult)
	if !overview.HasVideo || overview.DurationMs <= 0 {
		return nil, InvalidArg("media_analyze_requires_video", "结构化事实提取仅支持有效的视频素材")
	}
	version := strings.TrimSpace(args.ExpectedVersion)
	if version == "" {
		version = overview.Source.Version
	}

	maxMs := maxFactIRTotalMs
	if args.MaxDurationSec >= 5 && args.MaxDurationSec <= 60 {
		maxMs = int64(args.MaxDurationSec) * 1000
	}
	analyzeEndMs := overview.DurationMs
	truncated := false
	if analyzeEndMs > maxMs {
		analyzeEndMs = maxMs
		truncated = true
	}

	// Step 2: Run local FFmpeg scene-cut detection (free, exact timestamps).
	thresh := defaultFactIRThresh
	if args.SceneThreshold != nil && *args.SceneThreshold >= minMediaSceneThreshold && *args.SceneThreshold <= maxMediaSceneThreshold {
		thresh = *args.SceneThreshold
	}
	checkParams, _ := json.Marshal(mediaArgs{
		CanvasID:        args.CanvasID,
		NodeID:          args.NodeID,
		AssetID:         args.AssetID,
		ResourceID:      args.ResourceID,
		ExpectedVersion: version,
		StartMs:         0,
		EndMs:           analyzeEndMs,
		DetectScenes:    true,
		SceneThreshold:  &thresh,
	})
	var cutsMs []int64
	if checkVal, checkErr := runMedia(ctx, "media.check", checkParams); checkErr == nil {
		if checkRes, ok := checkVal.(MediaResult); ok {
			cutsMs = mergeNearbyCutsMs(checkRes.SceneCutsMs, 600)
		}
	}

	// Step 3: Plan <=15s chunks aligned to scene cuts, extract MP4 parts sequentially (zero DB lock contention).
	chunks := planFactIRChunks(analyzeEndMs, cutsMs)
	type preparedChunk struct {
		index   int
		window  MediaInterval
		part    MediaPart
		prompt  string
		cutsSec []float64
	}
	prepared := make([]preparedChunk, 0, len(chunks))
	for i, win := range chunks {
		inspectParams, _ := json.Marshal(mediaArgs{
			CanvasID:        args.CanvasID,
			NodeID:          args.NodeID,
			AssetID:         args.AssetID,
			ResourceID:      args.ResourceID,
			ExpectedVersion: version,
			StartMs:         win.StartMs,
			EndMs:           win.EndMs,
			Mode:            "video",
		})
		inspectVal, inspectErr := runMedia(ctx, "media.inspect", inspectParams)
		if inspectErr != nil {
			return nil, inspectErr
		}
		inspectRes := inspectVal.(MediaResult)
		if len(inspectRes.Content) != 1 || inspectRes.Content[0].MimeType != "video/mp4" {
			return nil, InvalidArg("media_analyze_requires_video", "无法读取视频切片内容")
		}
		chunkCuts := relativeCutsSec(cutsMs, win.StartMs, win.EndMs)
		prompt := buildFactIRExtractionPrompt(
			float64(win.EndMs-win.StartMs)/1000.0,
			float64(win.StartMs)/1000.0,
			float64(overview.DurationMs)/1000.0,
			overview.HasAudio,
			chunkCuts,
		)
		prepared = append(prepared, preparedChunk{
			index:   i,
			window:  win,
			part:    inspectRes.Content[0],
			prompt:  prompt,
			cutsSec: chunkCuts,
		})
	}

	// Step 4: Call Omni reviewer concurrently across <=15s chunks for 3-4x speedup on 20-60s clips.
	// Cancel sibling chunk requests immediately if any chunk fails.
	type chunkOutcome struct {
		obs MediaReviewObservation
		ir  *MediaFactIR
		err error
	}
	outcomes := make([]chunkOutcome, len(prepared))
	reviewCtx, cancelReview := context.WithCancel(ctx.Context)
	defer cancelReview()
	var wg sync.WaitGroup
	for i, item := range prepared {
		wg.Add(1)
		go func(idx int, pc preparedChunk) {
			defer wg.Done()
			obs, reviewErr := reviewer.ReviewMedia(reviewCtx, pc.part, pc.prompt)
			if reviewErr != nil {
				outcomes[idx] = chunkOutcome{err: reviewErr}
				cancelReview()
				return
			}
			parsed, parseErr := parseMediaFactIRJSON(obs.Text, float64(pc.window.EndMs-pc.window.StartMs)/1000.0)
			if parseErr != nil {
				outcomes[idx] = chunkOutcome{obs: obs, err: parseErr}
				cancelReview()
				return
			}
			outcomes[idx] = chunkOutcome{obs: obs, ir: parsed}
		}(i, item)
	}
	wg.Wait()

	var reviewModel string
	chunkIRs := make([]mergedChunkInput, 0, len(outcomes))
	for i, out := range outcomes {
		if out.err != nil {
			return nil, out.err
		}
		if reviewModel == "" && strings.TrimSpace(out.obs.Model) != "" {
			reviewModel = strings.TrimSpace(out.obs.Model)
		}
		chunkIRs = append(chunkIRs, mergedChunkInput{
			offsetSec: float64(prepared[i].window.StartMs) / 1000.0,
			lengthSec: float64(prepared[i].window.EndMs-prepared[i].window.StartMs) / 1000.0,
			ir:        out.ir,
		})
	}

	cutsSec := make([]float64, 0, len(cutsMs))
	for _, ms := range cutsMs {
		cutsSec = append(cutsSec, round2(float64(ms)/1000.0))
	}
	actualAnalyzedMs := prepared[len(prepared)-1].window.EndMs
	merged := mergeChunkFactIRs(chunkIRs, MediaFactMeta{
		DurationSec:        round2(float64(overview.DurationMs) / 1000.0),
		AnalyzedSec:        round2(float64(actualAnalyzedMs) / 1000.0),
		HasAudio:           overview.HasAudio,
		FFmpegSceneCutsSec: cutsSec,
		Truncated:          truncated || actualAnalyzedMs < overview.DurationMs,
	})

	compiled := compileMediaFactIR(merged, compileFactsOptions{
		OutputMode:         args.OutputMode,
		TargetModel:        args.TargetModel,
		IncludeNegative:    boolOrDefault(args.IncludeNegative, true),
		IncludeAudio:       boolOrDefault(args.IncludeAudio, true),
		SeparateLocks:      boolOrDefault(args.SeparateLocks, true),
		ReplacementSubject: args.ReplacementSubject,
	})

	return mediaAnalyzeFactsResult{
		Source:         overview.Source,
		ReviewModel:    reviewModel,
		ChunksAnalyzed: len(prepared),
		FactIR:         merged,
		Compiled:       compiled,
	}, nil
}

func mergeNearbyCutsMs(raw []int64, minGapMs int64) []int64 {
	if len(raw) == 0 {
		return nil
	}
	sorted := append([]int64(nil), raw...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	out := make([]int64, 0, len(sorted))
	for _, ms := range sorted {
		if ms <= 0 {
			continue
		}
		if len(out) == 0 || ms-out[len(out)-1] >= minGapMs {
			out = append(out, ms)
		}
	}
	return out
}

// planFactIRChunks splits a video timeline into <=15s intervals, preferring real
// FFmpeg scene cuts near the end of each window so shots aren't sliced mid-action.
func planFactIRChunks(totalMs int64, cutsMs []int64) []MediaInterval {
	if totalMs <= 0 {
		return nil
	}
	if totalMs <= maxFactIRChunkMs {
		return []MediaInterval{{StartMs: 0, EndMs: totalMs}}
	}
	chunks := make([]MediaInterval, 0, maxFactIRChunks)
	start := int64(0)
	for start < totalMs && len(chunks) < maxFactIRChunks {
		remaining := totalMs - start
		if remaining <= maxFactIRChunkMs || len(chunks) == maxFactIRChunks-1 {
			end := start + min(remaining, maxFactIRChunkMs)
			chunks = append(chunks, MediaInterval{StartMs: start, EndMs: end})
			break
		}
		limit := start + maxFactIRChunkMs
		remainingSlotsAfter := int64(maxFactIRChunks - len(chunks) - 1)
		bestCut := int64(0)
		for _, cut := range cutsMs {
			// Only align to a scene cut if the remaining chunk budget still covers totalMs without truncating the tail.
			if cut >= start+minFactIRChunkMs && cut <= limit && remainingSlotsAfter*maxFactIRChunkMs >= totalMs-cut {
				bestCut = cut
			}
		}
		end := limit
		if bestCut > 0 {
			end = bestCut
		}
		chunks = append(chunks, MediaInterval{StartMs: start, EndMs: end})
		start = end
	}
	return chunks
}

func relativeCutsSec(cutsMs []int64, startMs, endMs int64) []float64 {
	var out []float64
	for _, ms := range cutsMs {
		if ms > startMs+250 && ms < endMs-250 {
			out = append(out, round2(float64(ms-startMs)/1000.0))
		}
	}
	return out
}

func buildFactIRExtractionPrompt(chunkDurSec, offsetSec, totalDurSec float64, hasAudio bool, cutsSec []float64) string {
	cutsStr := "无明显硬切（单镜头或连续长镜）"
	if len(cutsSec) > 0 {
		parts := make([]string, len(cutsSec))
		for i, s := range cutsSec {
			parts[i] = fmt.Sprintf("%.2fs", s)
		}
		cutsStr = strings.Join(parts, ", ")
	}
	audioLine := "- 音轨状态：含内嵌音轨（请务必仔细听辨实际语种、原话台词、说话人性别/音色、音效 SFX 与配乐 BGM）。"
	if !hasAudio {
		audioLine = "- 音轨状态：静音无音轨（audioFacts.audioObservable 必须填 false，严禁编造任何台词或音效）。"
	}
	segmentNote := ""
	if offsetSec > 0 || chunkDurSec+0.5 < totalDurSec {
		segmentNote = fmt.Sprintf("- 当前片段位置：原片（总长 %.2fs）中从 %.2fs 开始的 %.2fs 切片；shots 时间请以本切片起点 0.00s 到 %.2fs 标注。\n", totalDurSec, offsetSec, chunkDurSec, chunkDurSec)
	}
	return fmt.Sprintf(`你是一名专业影视拉片分析师。请严格基于客观视听事实解析输入视频，只输出**严格合法的 JSON**（不要输出 JSON 以外的解释文字）。

本地 FFmpeg 精确测量（绝对事实，以此为准）：
- 本段精确时长：%.2f 秒
%s- FFmpeg 检测到的视觉转场切点（相对本段起点）：%s
%s

严格防幻觉规则：
1. 只记录亲眼看到与亲耳听到的事实；不确定填 "unclear" 或 "none"，**严禁脑补未出现的台词、人物性别、道具或动作**。
2. 仔细辨认主角真实性别、发型、妆容、服饰细节与周围背景群像/怪物/配角数量，切勿凭题材刻板印象误判性别。
3. 听清实际台词语种与原句（如中文、韩语、英语等原样记录），同时记录具体音效（SFX）与配乐（BGM）。
4. shots 按时间顺序无缝覆盖 0.00s 到 %.2fs，写清景别、运镜方式/速度、主体与群像动作、特效与该拍声音落点；action 与 audioCue 中请直接写自然主体描述（如“主角”“魔兽群”），严禁出现 char_1 / loc_1 等内部编号；sfx 条目不要附带时间区间后缀。

严格按此 JSON Schema 输出：
{
  "styleDNA": {
    "visualStyle": "画面风格/渲染质感（如写实电影/3D玄幻/实拍口播/二次元）",
    "colorPalette": "主色调与强调色",
    "lighting": "主光方向、环境光与特效光",
    "cameraLanguage": "整体运镜风格与镜头语言",
    "pacingProfile": "剪辑节奏与单拍时长特征"
  },
  "entities": [
    {
      "id": "char_1",
      "role": "protagonist | supporting | antagonist_group",
      "apparentGender": "female | male | unclear | non-human",
      "appearance": "外貌、发型、妆容、体型",
      "costumeAndProps": "服饰配色细节与手持道具"
    }
  ],
  "locations": [
    {"id": "loc_1", "name": "场景简称", "details": "地貌、建筑、天气与远景元素"}
  ],
  "audioFacts": {
    "audioObservable": true,
    "hasSpeech": true,
    "speechLanguage": "实际听到的语种或 none",
    "verbatimOrSummarySpeech": "实际听到的原话/台词内容，无则写 none",
    "voiceProfile": "说话人性别、音色与情绪",
    "sfx": ["具体音效1", "具体音效2"],
    "bgm": "配乐乐器与情绪，无则写 none"
  },
  "shots": [
    {
      "index": 1,
      "startSec": 0.0,
      "endSec": 2.0,
      "locationId": "loc_1",
      "shotSize": "景别",
      "cameraMovement": "运镜方向与速度",
      "action": "主体与背景/群像的具体动态动作",
      "vfx": "特效、粒子、烟雾、光效或 none",
      "audioCue": "该时间段的声音/台词/音效落点"
    }
  ],
  "textOverlays": {
    "hasHardSubtitles": false,
    "hasWatermark": false,
    "notes": "画面中是否出现硬字幕、台标或文字"
  }
}`, chunkDurSec, segmentNote, cutsStr, audioLine, chunkDurSec)
}

func extractJSONObject(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if start := strings.Index(trimmed, "```"); start >= 0 {
		rest := trimmed[start+3:]
		if nl := strings.Index(rest, "\n"); nl >= 0 {
			rest = rest[nl+1:]
		}
		if end := strings.Index(rest, "```"); end >= 0 {
			trimmed = strings.TrimSpace(rest[:end])
		}
	}
	first := strings.IndexByte(trimmed, '{')
	last := strings.LastIndexByte(trimmed, '}')
	if first >= 0 && last > first {
		return trimmed[first : last+1]
	}
	return trimmed
}

func parseMediaFactIRJSON(raw string, chunkDurSec float64) (*MediaFactIR, error) {
	cleaned := extractJSONObject(raw)
	var ir MediaFactIR
	if err := json.Unmarshal([]byte(cleaned), &ir); err != nil {
		return nil, PreconditionFailed("media_fact_ir_invalid_json", "多模态模型未返回有效的结构化事实 JSON，请重试", nil)
	}
	for i := range ir.Shots {
		if ir.Shots[i].StartSec < 0 {
			ir.Shots[i].StartSec = 0
		}
		if ir.Shots[i].EndSec <= ir.Shots[i].StartSec {
			ir.Shots[i].EndSec = round2(min(chunkDurSec, ir.Shots[i].StartSec+2.0))
		}
		if ir.Shots[i].EndSec > chunkDurSec+0.5 {
			ir.Shots[i].EndSec = round2(chunkDurSec)
		}
	}
	return &ir, nil
}

type mergedChunkInput struct {
	offsetSec float64
	lengthSec float64
	ir        *MediaFactIR
}

func mergeChunkFactIRs(chunks []mergedChunkInput, meta MediaFactMeta) MediaFactIR {
	out := MediaFactIR{
		Version:    mediaFactIRVersion,
		MediaMeta:  meta,
		Entities:   []MediaFactEntity{},
		Locations:  []MediaFactLocation{},
		AudioFacts: MediaFactAudio{SFX: []string{}},
		Shots:      []MediaFactShot{},
	}
	seenEntityIndex := map[string]int{}
	seenLocKey := map[string]bool{}
	seenSFX := map[string]bool{}
	var speeches []string
	var overlayNotes []string
	shotIndex := 1

	for _, ch := range chunks {
		if ch.ir == nil {
			continue
		}
		ir := ch.ir
		out.StyleDNA.VisualStyle = pickRicherPhrase(out.StyleDNA.VisualStyle, ir.StyleDNA.VisualStyle)
		out.StyleDNA.ColorPalette = pickRicherPhrase(out.StyleDNA.ColorPalette, ir.StyleDNA.ColorPalette)
		out.StyleDNA.Lighting = pickRicherPhrase(out.StyleDNA.Lighting, ir.StyleDNA.Lighting)
		out.StyleDNA.CameraLanguage = pickRicherPhrase(out.StyleDNA.CameraLanguage, ir.StyleDNA.CameraLanguage)
		out.StyleDNA.PacingProfile = pickRicherPhrase(out.StyleDNA.PacingProfile, ir.StyleDNA.PacingProfile)
		chunkEntityKeys := make([]struct {
			key string
			idx int
		}, 0, len(ir.Entities))
		for _, e := range ir.Entities {
			if strings.TrimSpace(e.Appearance) == "" && strings.TrimSpace(e.CostumeAndProps) == "" {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(e.Role))
			gender := strings.ToLower(strings.TrimSpace(e.ApparentGender))
			var key string
			switch role {
			case "protagonist":
				key = "protagonist"
			case "antagonist_group":
				key = "antagonist_group"
			default:
				appRunes := []rune(strings.ToLower(strings.TrimSpace(e.Appearance)))
				if len(appRunes) > 16 {
					appRunes = appRunes[:16]
				}
				key = role + "|" + gender + "|" + string(appRunes)
			}
			// Deduplicate across chunks without collapsing distinct supporting characters reported within the same chunk.
			if existingIdx, ok := seenEntityIndex[key]; ok {
				out.Entities[existingIdx].Appearance = pickRicherPhrase(out.Entities[existingIdx].Appearance, e.Appearance)
				out.Entities[existingIdx].CostumeAndProps = pickRicherPhrase(out.Entities[existingIdx].CostumeAndProps, e.CostumeAndProps)
				if (out.Entities[existingIdx].ApparentGender == "" || strings.EqualFold(out.Entities[existingIdx].ApparentGender, "unclear")) && !isNoneToken(gender) && gender != "unclear" {
					out.Entities[existingIdx].ApparentGender = e.ApparentGender
				}
				continue
			}
			if strings.TrimSpace(e.ID) == "" {
				e.ID = fmt.Sprintf("char_%d", len(out.Entities)+1)
			}
			newIdx := len(out.Entities)
			out.Entities = append(out.Entities, e)
			chunkEntityKeys = append(chunkEntityKeys, struct {
				key string
				idx int
			}{key: key, idx: newIdx})
		}
		for _, item := range chunkEntityKeys {
			if _, exists := seenEntityIndex[item.key]; !exists {
				seenEntityIndex[item.key] = item.idx
			}
		}
		for _, loc := range ir.Locations {
			name := strings.TrimSpace(loc.Name)
			details := strings.TrimSpace(loc.Details)
			if name == "" && details == "" {
				continue
			}
			key := strings.ToLower(name)
			if key == "" {
				detailRunes := []rune(strings.ToLower(details))
				if len(detailRunes) > 24 {
					detailRunes = detailRunes[:24]
				}
				key = string(detailRunes)
			}
			if seenLocKey[key] {
				continue
			}
			seenLocKey[key] = true
			if strings.TrimSpace(loc.ID) == "" {
				loc.ID = fmt.Sprintf("loc_%d", len(out.Locations)+1)
			}
			out.Locations = append(out.Locations, loc)
		}
		if ir.AudioFacts.AudioObservable {
			out.AudioFacts.AudioObservable = true
		}
		if ir.AudioFacts.HasSpeech {
			out.AudioFacts.HasSpeech = true
		}
		if out.AudioFacts.SpeechLanguage == "" || isNoneToken(out.AudioFacts.SpeechLanguage) {
			if !isNoneToken(ir.AudioFacts.SpeechLanguage) {
				out.AudioFacts.SpeechLanguage = strings.TrimSpace(ir.AudioFacts.SpeechLanguage)
			}
		}
		if out.AudioFacts.VoiceProfile == "" || isNoneToken(out.AudioFacts.VoiceProfile) {
			if !isNoneToken(ir.AudioFacts.VoiceProfile) {
				out.AudioFacts.VoiceProfile = strings.TrimSpace(ir.AudioFacts.VoiceProfile)
			}
		}
		if sp := strings.TrimSpace(ir.AudioFacts.VerbatimOrSummarySpeech); !isNoneToken(sp) {
			speeches = append(speeches, sp)
		}
		for _, sfx := range ir.AudioFacts.SFX {
			s := cleanFactSFXLabel(sfx)
			if isNoneToken(s) {
				continue
			}
			lk := strings.ToLower(s)
			if !seenSFX[lk] && len(out.AudioFacts.SFX) < maxMergedFactSFX {
				seenSFX[lk] = true
				out.AudioFacts.SFX = append(out.AudioFacts.SFX, s)
			}
		}
		if bgm := strings.TrimSpace(ir.AudioFacts.BGM); !isNoneToken(bgm) {
			out.AudioFacts.BGM = pickRicherPhrase(out.AudioFacts.BGM, bgm)
		}
		for _, sh := range ir.Shots {
			sh.Index = shotIndex
			shotIndex++
			sh.StartSec = round2(ch.offsetSec + sh.StartSec)
			sh.EndSec = round2(min(meta.AnalyzedSec, ch.offsetSec+sh.EndSec))
			if sh.EndSec <= sh.StartSec {
				sh.EndSec = round2(min(meta.AnalyzedSec, sh.StartSec+1.0))
			}
			out.Shots = append(out.Shots, sh)
		}
		if ir.TextOverlays.HasHardSubtitles {
			out.TextOverlays.HasHardSubtitles = true
		}
		if ir.TextOverlays.HasWatermark {
			out.TextOverlays.HasWatermark = true
		}
		if note := strings.TrimSpace(ir.TextOverlays.Notes); !isNoneToken(note) {
			overlayNotes = append(overlayNotes, note)
		}
	}

	if len(speeches) > 0 {
		out.AudioFacts.VerbatimOrSummarySpeech = strings.Join(dedupeStrings(speeches), " / ")
	} else if out.AudioFacts.VerbatimOrSummarySpeech == "" {
		out.AudioFacts.VerbatimOrSummarySpeech = "none"
	}
	if out.AudioFacts.BGM == "" {
		out.AudioFacts.BGM = "none"
	}
	if len(overlayNotes) > 0 {
		out.TextOverlays.Notes = strings.Join(dedupeStrings(overlayNotes), "；")
	}
	if !meta.HasAudio {
		out.AudioFacts.AudioObservable = false
		out.AudioFacts.HasSpeech = false
	}
	return out
}

func isNoneToken(s string) bool {
	l := strings.ToLower(strings.TrimSpace(s))
	return l == "" || l == "none" || l == "null" || l == "n/a" || l == "unobservable" || l == "无"
}

func pickRicherPhrase(base, candidate string) string {
	b, c := strings.TrimSpace(base), strings.TrimSpace(candidate)
	if isNoneToken(c) {
		return b
	}
	if isNoneToken(b) {
		return c
	}
	if len([]rune(c)) > len([]rune(b)) {
		return c
	}
	return b
}

func cleanFactSFXLabel(raw string) string {
	cleaned := strings.TrimSpace(chunkLocalTimeNoteRe.ReplaceAllString(strings.TrimSpace(raw), ""))
	return strings.TrimRight(cleaned, "，,;；:： ")
}

func dedupeStrings(items []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(items))
	for _, it := range items {
		k := strings.TrimSpace(it)
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, k)
	}
	return out
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func boolOrDefault(ptr *bool, fallback bool) bool {
	if ptr == nil {
		return fallback
	}
	return *ptr
}
