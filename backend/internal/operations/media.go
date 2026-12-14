package operations

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"qisitv/backend/internal/editing"
	"qisitv/backend/internal/mediatools"
	"qisitv/backend/internal/timelinesources"
)

// MediaSourceOpener is optional: domain implementations must open only owned,
// ready resource bytes. No path or URL received from a model reaches ffmpeg.
type MediaSourceOpener interface {
	OpenMediaResource(context.Context, string, string) (io.ReadCloser, error)
}

type MediaSource struct {
	CanvasID      string `json:"canvasId"`
	NodeID        string `json:"nodeId,omitempty"`
	AssetID       string `json:"assetId,omitempty"`
	ResourceID    string `json:"resourceId"`
	Version       string `json:"version"`
	StartMs       int64  `json:"startMs"`
	EndMs         int64  `json:"endMs"`
	TimestampKind string `json:"timestampKind,omitempty"`
}

type MediaPart struct {
	Type     string      `json:"type"`
	MimeType string      `json:"mimeType"`
	Data     string      `json:"data"`
	SHA256   string      `json:"sha256"`
	Source   MediaSource `json:"source"`
}

type MediaResult struct {
	Source           MediaSource            `json:"source"`
	DurationMs       int64                  `json:"durationMs"`
	HasVideo         bool                   `json:"hasVideo"`
	HasAudio         bool                   `json:"hasAudio"`
	Content          []MediaPart            `json:"content"`
	BlackIntervals   []MediaInterval        `json:"blackIntervals,omitempty"`
	FreezeIntervals  []MediaInterval        `json:"freezeIntervals,omitempty"`
	SilenceIntervals []MediaInterval        `json:"silenceIntervals,omitempty"`
	SilenceDetection *MediaSilenceDetection `json:"silenceDetection,omitempty"`
	SceneCutsMs      []int64                `json:"sceneCutsMs,omitempty"`
	SceneDetection   *MediaSceneDetection   `json:"sceneDetection,omitempty"`
	MeanDB           *float64               `json:"meanDb,omitempty"`
	PeakDB           *float64               `json:"peakDb,omitempty"`
	LoudnessLUFS     *float64               `json:"loudnessLufs,omitempty"`
	TruePeakDBFS     *float64               `json:"truePeakDbfs,omitempty"`
	Note             string                 `json:"note,omitempty"`
	Evidence         []string               `json:"evidence,omitempty"`
	Image            *MediaImageRead        `json:"image,omitempty"`
}

type MediaSilenceDetection struct {
	NoiseDB           float64 `json:"noiseDb"`
	MinimumDurationMs int64   `json:"minimumDurationMs"`
	TimestampKind     string  `json:"timestampKind"`
}

type MediaSceneDetection struct {
	Threshold     float64 `json:"threshold"`
	TimestampKind string  `json:"timestampKind"`
}

type MediaInterval struct {
	StartMs int64 `json:"startMs"`
	EndMs   int64 `json:"endMs"`
}

type mediaArgs struct {
	CanvasID        string                `json:"canvasId"`
	NodeID          string                `json:"nodeId"`
	AssetID         string                `json:"assetId"`
	ResourceID      string                `json:"resourceId"`
	ExpectedVersion string                `json:"expectedVersion"`
	StartMs         int64                 `json:"startMs"`
	EndMs           int64                 `json:"endMs"`
	Mode            string                `json:"mode"`
	Evidence        *mediaEvidenceRequest `json:"evidence,omitempty"`
	ImageCrop       *MediaImageCrop       `json:"imageCrop,omitempty"`
	DetectScenes    bool                  `json:"detectScenes,omitempty"`
	SceneThreshold  *float64              `json:"sceneThreshold,omitempty"`
	SilenceNoiseDB  *float64              `json:"silenceNoiseDb,omitempty"`
	SilenceMinMs    *int                  `json:"silenceMinMs,omitempty"`
}

const (
	defaultMediaSceneThreshold = 0.35
	minMediaSceneThreshold     = 0.1
	maxMediaSceneThreshold     = 0.9
	maxMediaSceneCuts          = 200

	defaultMediaSilenceNoiseDB = -35.0
	minMediaSilenceNoiseDB     = -60.0
	maxMediaSilenceNoiseDB     = -10.0

	defaultMediaSilenceMinMs = 120
	minMediaSilenceMinMs     = 100
	maxMediaSilenceMinMs     = 5000
)

type mediaCheckOptions struct {
	detectScenes   bool
	sceneThreshold float64
	silenceNoiseDB float64
	silenceMinMs   int
}

func resolveMediaCheckOptions(operation string, args mediaArgs) (mediaCheckOptions, error) {
	hasCheckOption := args.DetectScenes || args.SceneThreshold != nil || args.SilenceNoiseDB != nil || args.SilenceMinMs != nil
	if operation != "media.check" {
		if hasCheckOption {
			return mediaCheckOptions{}, InvalidArg("invalid_media_check", "detectScenes、sceneThreshold、silenceNoiseDb 和 silenceMinMs 仅适用于 media.check")
		}
		return mediaCheckOptions{}, nil
	}
	opts := mediaCheckOptions{
		detectScenes:   args.DetectScenes,
		sceneThreshold: defaultMediaSceneThreshold,
		silenceNoiseDB: defaultMediaSilenceNoiseDB,
		silenceMinMs:   defaultMediaSilenceMinMs,
	}
	if args.SceneThreshold != nil {
		v := *args.SceneThreshold
		if math.IsNaN(v) || math.IsInf(v, 0) || v < minMediaSceneThreshold || v > maxMediaSceneThreshold {
			return mediaCheckOptions{}, InvalidArg("invalid_media_check", "sceneThreshold 必须在 0.1 到 0.9 之间")
		}
		opts.sceneThreshold = v
	}
	if args.SilenceNoiseDB != nil {
		v := *args.SilenceNoiseDB
		if math.IsNaN(v) || math.IsInf(v, 0) || v < minMediaSilenceNoiseDB || v > maxMediaSilenceNoiseDB {
			return mediaCheckOptions{}, InvalidArg("invalid_media_check", "silenceNoiseDb 必须在 -60 到 -10 dB 之间")
		}
		opts.silenceNoiseDB = v
	}
	if args.SilenceMinMs != nil {
		v := *args.SilenceMinMs
		if v < minMediaSilenceMinMs || v > maxMediaSilenceMinMs {
			return mediaCheckOptions{}, InvalidArg("invalid_media_check", "silenceMinMs 必须在 100 到 5000 毫秒之间")
		}
		opts.silenceMinMs = v
	}
	return opts, nil
}

type mediaEvidenceRequest struct {
	StartMs *int64   `json:"startMs"`
	EndMs   *int64   `json:"endMs"`
	Modes   []string `json:"modes"`
	Checks  bool     `json:"checks"`
}

const mediaEvidenceSchema = `{"type":"object","description":"一次读取15秒内区间的证据","properties":{"startMs":{"type":"integer"},"endMs":{"type":"integer"},"modes":{"type":"array","items":{"type":"string","enum":["frames","video","audio"]}},"checks":{"type":"boolean"}},"required":["startMs","endMs","modes"]}`
const mediaCheckOptionsSchema = `,"detectScenes":{"type":"boolean","description":"是否运行画面切点检测（默认 false，零额外开销）"},"sceneThreshold":{"type":"number","minimum":0.1,"maximum":0.9,"description":"切点检测敏感度阈值（0.1–0.9，默认 0.35）"},"silenceNoiseDb":{"type":"number","minimum":-60,"maximum":-10,"description":"静音检测噪声阈值（-60 到 -10 dB，默认 -35）"},"silenceMinMs":{"type":"integer","minimum":100,"maximum":5000,"description":"静音最短持续毫秒数（100–5000，默认 120）"}`

// ValidateMediaReference shares owned-node, asset, and verified resource checks
// with chat admission. Unscoped client-supplied resource IDs are still blocked
// by AssistantScope and OwnedReadyResource ownership checks.
func ValidateMediaReference(domain Domain, userID, canvasID, nodeID, assetID, resourceID string) (string, error) {
	id, err := resolveMediaResource(&Context{Domain: domain, UserID: userID}, mediaArgs{
		CanvasID: canvasID, NodeID: nodeID, AssetID: assetID, ResourceID: resourceID,
	})
	if err != nil {
		return "", err
	}
	resource, err := domain.OwnedReadyResource(userID, id)
	if err != nil {
		return "", err
	}
	return resource.MimeType, nil
}

func registerMediaOps(r *Registry) {
	registerMediaReview(r)
	registerMediaFactOps(r)
	registerMediaTranscribe(r)
	summaries := map[string]string{
		"media.overview": "获取媒体版本、时长与概览（可选15秒内 evidence）；概览不能替代连续影音审查",
		"media.inspect":  "读取媒体片段（每次最多 15 秒；图片可用 imageCrop 分区查看）",
		"media.check":    "客观测量黑屏、音量、静音停顿与可选切点（detectScenes）；不能判断声音内容，不能替代实际听看",
	}
	for _, id := range []string{"media.overview", "media.inspect", "media.check"} {
		operation := id
		required := `["canvasId"]`
		versionProp := ""
		if operation != "media.overview" {
			required = `["canvasId","expectedVersion"]`
			versionProp = `,"expectedVersion":{"type":"string","minLength":1}`
		}
		properties := ""
		if operation == "media.overview" {
			properties = `,"evidence":` + mediaEvidenceSchema
		} else if operation == "media.inspect" {
			properties = `,"imageCrop":` + mediaImageCropSchema
		} else if operation == "media.check" {
			properties = mediaCheckOptionsSchema
		}
		r.Register(Op{AssistantCanvas: true, ID: operation, Summary: summaries[operation], ReadOnly: true, Scope: ScopeCanvas,
			Params:  json.RawMessage(fmt.Sprintf(`{"type":"object","properties":{"canvasId":{"type":"string"},"nodeId":{"type":"string"},"assetId":{"type":"string"},"resourceId":{"type":"string"}%s,"startMs":{"type":"integer"},"endMs":{"type":"integer"},"mode":{"type":"string","description":"frames静态截图（不能判断连续运动或声音）；video连续；audio声音","enum":["frames","video","audio"]}%s},"required":%s}`, versionProp, properties, required)),
			Handler: func(ctx *Context, raw json.RawMessage) (any, error) { return runMedia(ctx, operation, raw) }})
	}
}

func resolveMediaResource(ctx *Context, args mediaArgs) (string, error) {
	nodeID := strings.TrimSpace(args.NodeID)
	assetID := strings.TrimSpace(args.AssetID)
	resourceID := strings.TrimSpace(args.ResourceID)
	if strings.TrimSpace(args.CanvasID) == "" || (nodeID != "" && assetID != "") || (nodeID == "" && assetID == "" && resourceID == "") {
		return "", InvalidArg("invalid_media_target", "指定 canvasId 和一个 nodeId、assetId 或已附带 resourceId")
	}
	// Read the owned canvas even for asset/resource targets; scope authorization is enforced
	// by the registry before this function, not by model-provided claims.
	raw, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return "", mapDomainError(err)
	}
	if nodeID == "" && assetID == "" {
		return resourceID, nil
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", AsError(err)
	}
	var target any
	if nodeID != "" {
		for _, candidate := range canvasNodes(doc) {
			if node, ok := candidate.(map[string]any); ok && node["id"] == nodeID {
				target = node
				break
			}
		}
		if target == nil {
			return "", PermissionDenied("node_not_in_canvas", "节点不属于指定画布")
		}
	} else {
		asset, err := ctx.Domain.OwnedAsset(ctx.UserID, assetID)
		if err != nil {
			return "", mapDomainError(err)
		}
		if asset == nil {
			return "", NotFound("asset_not_found", "素材不存在")
		}
		if err := json.Unmarshal([]byte(asset.PayloadJSON), &target); err != nil {
			return "", PreconditionFailed("media_reference_unreadable", "素材引用无法读取", nil)
		}
	}
	ids := map[string]bool{}
	collectMediaResourceIDs(target, ids)
	if resourceID != "" {
		if !ids[resourceID] {
			return "", PermissionDenied("media_not_referenced", "这个资源未关联到指定素材或节点")
		}
		return resourceID, nil
	}
	if len(ids) != 1 {
		return "", InvalidArg("media_resource_required", "目标必须有一个媒体资源，或指定其关联的 resourceId")
	}
	for id := range ids {
		return id, nil
	}
	return "", NotFound("media_not_found", "媒体不存在")
}

func collectMediaResourceIDs(value any, ids map[string]bool) {
	timelinesources.CollectMediaResourceIDs(value, ids)
}

// ReferencedMediaResourceIDs extracts canonical references from an already owned
// document. Callers still validate each resource ownership and readiness.
func ReferencedMediaResourceIDs(raw json.RawMessage) ([]string, error) {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	ids := map[string]bool{}
	collectMediaResourceIDs(value, ids)
	result := make([]string, 0, len(ids))
	for id := range ids {
		result = append(result, id)
	}
	sort.Strings(result)
	return result, nil
}

const maxMediaSourceBytes int64 = 256 << 20
const maxMediaPartBytes int64 = 8 << 20

type contextReader struct {
	context.Context
	io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.Context.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func runMedia(opCtx *Context, operation string, raw json.RawMessage) (any, error) {
	var args mediaArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	if args.ImageCrop != nil && (operation != "media.inspect" || (args.Mode != "" && args.Mode != "frames") || args.StartMs != 0 || args.EndMs != 0 || !args.ImageCrop.valid()) {
		return nil, InvalidArg("invalid_image_crop", "图片局部范围必须位于原图内，且只能用于图片的零区间 frames 检查")
	}
	if _, err := resolveMediaCheckOptions(operation, args); err != nil {
		return nil, err
	}
	if args.Evidence != nil {
		if operation != "media.overview" || args.Evidence.StartMs == nil || args.Evidence.EndMs == nil || len(args.Evidence.Modes) == 0 || len(args.Evidence.Modes) > 3 {
			return nil, InvalidArg("invalid_media_evidence", "仅 overview 支持 evidence，明确提供 startMs、endMs 和1至3种模式")
		}
		if *args.Evidence.StartMs < 0 || *args.Evidence.EndMs <= *args.Evidence.StartMs || *args.Evidence.EndMs-*args.Evidence.StartMs > 15000 {
			return nil, InvalidArg("invalid_media_interval", "证据区间必须为明确的正区间，每次最多15秒")
		}
		seen := map[string]bool{}
		for _, mode := range args.Evidence.Modes {
			if (mode != "frames" && mode != "video" && mode != "audio") || seen[mode] {
				return nil, InvalidArg("invalid_media_evidence", "证据模式只能为不重复的 frames、video、audio")
			}
			seen[mode] = true
		}
	}
	resourceID, err := resolveMediaResource(opCtx, args)
	if err != nil {
		return nil, err
	}
	resource, err := opCtx.Domain.OwnedReadyResource(opCtx.UserID, resourceID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if resource == nil || resource.Size > maxMediaSourceBytes {
		return nil, PreconditionFailed("media_too_large", "当前媒体检查支持 256 MiB 以内的素材", nil)
	}
	isImage := strings.HasPrefix(resource.MimeType, "image/") || strings.EqualFold(resource.Kind, "image")
	genericMime := resource.MimeType == "" || resource.MimeType == "application/octet-stream"
	if args.ImageCrop != nil && !isImage && !genericMime {
		return nil, InvalidArg("invalid_image_crop", "局部图片检查仅适用于图片素材")
	}
	opener, ok := opCtx.Domain.(MediaSourceOpener)
	if !ok {
		return nil, Unsupported("media_unavailable", "当前工作区不支持媒体检查")
	}
	ctx, cancel := context.WithTimeout(opCtx.Context, 90*time.Second)
	defer cancel()
	body, err := opener.OpenMediaResource(ctx, opCtx.UserID, resourceID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if body == nil {
		return nil, PreconditionFailed("media_unavailable", "媒体暂时无法读取", nil)
	}
	defer body.Close()
	readDone := make(chan struct{})
	defer close(readDone)
	go func() {
		select {
		case <-ctx.Done():
			_ = body.Close()
		case <-readDone:
		}
	}()
	dir, err := os.MkdirTemp("", "beeftv-media-*")
	if err != nil {
		return nil, PreconditionFailed("media_storage_unavailable", "媒体检查临时空间不可用", nil)
	}
	defer os.RemoveAll(dir)
	input := filepath.Join(dir, "source")
	file, err := os.OpenFile(input, os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return nil, PreconditionFailed("media_storage_unavailable", "媒体检查临时空间不可用", nil)
	}
	hash := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(file, hash), io.LimitReader(contextReader{ctx, body}, maxMediaSourceBytes+1))
	closeErr := file.Close()
	if copyErr != nil || closeErr != nil {
		return nil, PreconditionFailed("media_read_failed", "媒体读取失败", nil)
	}
	if n > maxMediaSourceBytes {
		return nil, PreconditionFailed("media_too_large", "当前媒体检查支持 256 MiB 以内的素材", nil)
	}
	// Uploaded playlists may point at unrelated local files or network URLs.
	// Accept self-contained binary containers only before invoking any decoder.
	if !selfContainedMedia(input) {
		return nil, Unsupported("media_format_unsupported", "当前检查支持常见图片、MP4、WebM、WAV、MP3、OGG 和 FLAC 文件")
	}
	if !isImage && genericMime {
		if _, _, cfgErr := imageConfig(input); cfgErr == nil || cfgErr == errImageTooManyPixels {
			isImage = true
		}
	}
	if args.ImageCrop != nil && !isImage {
		return nil, InvalidArg("invalid_image_crop", "局部图片检查仅适用于图片素材")
	}
	version := hex.EncodeToString(hash.Sum(nil))
	if operation != "media.overview" && args.ExpectedVersion == "" {
		return nil, InvalidArg("media_version_required", "先读取 overview，再提供 expectedVersion")
	}
	if operation != "media.overview" && args.ExpectedVersion != "" && args.ExpectedVersion != version {
		return nil, Conflict("stale_media_version", "素材内容已变化，请重新读取 overview", map[string]any{"currentVersion": version})
	}
	facts, err := probeMediaFacts(ctx, input, isImage)
	if err != nil {
		if err == errImageTooManyPixels {
			return nil, PreconditionFailed("media_too_large", "图片像素超过 3200 万上限", nil)
		}
		if isImage {
			return nil, Unsupported("media_format_unsupported", "当前图片检查支持 PNG、JPEG、WebP、GIF、BMP 和 TIFF 文件")
		}
		return nil, PreconditionFailed("media_probe_failed", "无法检查媒体，请确认 ffprobe 已安装且素材可读取", nil)
	}
	prepared := preparedMedia{input: input, directory: dir, source: MediaSource{CanvasID: args.CanvasID, NodeID: args.NodeID, AssetID: args.AssetID, ResourceID: resourceID, Version: version}, facts: facts, image: isImage}
	if args.Evidence == nil {
		return prepared.read(ctx, operation, args)
	}
	args.StartMs, args.EndMs = *args.Evidence.StartMs, *args.Evidence.EndMs
	modes := append([]string{}, args.Evidence.Modes...)
	if args.Evidence.Checks {
		modes = append(modes, "check")
	}
	var result MediaResult
	var total int64
	for index, mode := range modes {
		args.Mode = mode
		op := "media.inspect"
		if mode == "check" {
			op = "media.check"
		}
		part, err := prepared.read(ctx, op, args)
		if err != nil {
			return nil, err
		}
		if index == 0 {
			result = part
		} else if mode == "check" {
			result.BlackIntervals, result.FreezeIntervals = part.BlackIntervals, part.FreezeIntervals
			result.MeanDB, result.PeakDB, result.LoudnessLUFS, result.TruePeakDBFS = part.MeanDB, part.PeakDB, part.LoudnessLUFS, part.TruePeakDBFS
			result.SilenceIntervals, result.SilenceDetection, result.Note = part.SilenceIntervals, part.SilenceDetection, part.Note
		} else {
			result.Content = append(result.Content, part.Content...)
		}
		for _, content := range part.Content {
			// File parts are generated and base64 encoded locally; account for
			// the entire bundle, not each mode's independent allowance.
			total += int64(base64.StdEncoding.DecodedLen(len(content.Data)))
		}
		if total > maxMediaPartBytes {
			return nil, PreconditionFailed("media_part_too_large", "媒体证据总量过大，请缩小检查区间或减少模式", nil)
		}
	}
	result.Evidence = modes
	return result, nil
}

// Every mode reads the same owned snapshot prepared by runMedia. No mode
// resolves mutable node references, reopens source bytes, hashes or probes.
type preparedMedia struct {
	input, directory string
	source           MediaSource
	facts            editing.SourceFacts
	image            bool
}

func (p preparedMedia) read(ctx context.Context, operation string, args mediaArgs) (MediaResult, error) {
	facts, image, input, dir := p.facts, p.image, p.input, p.directory
	if operation == "media.overview" {
		args.StartMs = 0
		args.EndMs = facts.DurationMs
	}
	if operation == "media.check" && args.StartMs == 0 && args.EndMs == 0 {
		args.EndMs = facts.DurationMs
	}
	if !image && (args.StartMs < 0 || args.EndMs <= args.StartMs || args.EndMs > facts.DurationMs) {
		return MediaResult{}, InvalidArg("invalid_media_interval", "片段区间必须位于素材时长内")
	}
	if image && (args.StartMs != 0 || args.EndMs != 0 || args.Mode == "video" || args.Mode == "audio" || operation == "media.check") {
		return MediaResult{}, InvalidArg("invalid_media_interval", "图片仅支持 overview 或零区间的 frames 检查")
	}
	if operation == "media.inspect" && args.EndMs-args.StartMs > 15000 {
		return MediaResult{}, InvalidArg("media_interval_too_long", "每次查看或听取最多 15 秒")
	}
	if operation == "media.check" && args.EndMs-args.StartMs > 300000 {
		return MediaResult{}, InvalidArg("media_interval_too_long", "每次客观检测最多 5 分钟")
	}
	source := p.source
	source.StartMs, source.EndMs = args.StartMs, args.EndMs
	result := MediaResult{Source: source, DurationMs: facts.DurationMs, HasVideo: facts.HasVideo, HasAudio: facts.HasAudio, Content: []MediaPart{}}
	if image {
		return p.readImage(ctx, operation, args, result)
	}
	bin, err := editing.ResolveFFmpegBinary()
	if err != nil {
		return MediaResult{}, PreconditionFailed("media_ffmpeg_unavailable", "媒体检查需要 ffmpeg", nil)
	}
	if operation == "media.check" {
		opts, err := resolveMediaCheckOptions(operation, args)
		if err != nil {
			return MediaResult{}, err
		}
		command := []string{"-nostdin", "-hide_banner", "-ss", mediaSeconds(args.StartMs), "-i", input, "-t", mediaSeconds(args.EndMs - args.StartMs)}
		hasFilterListing := mediatools.SupportsFFmpegFilter(bin, "null")
		if facts.HasVideo {
			vf := "blackdetect=d=0.15:pix_th=0.1"
			if !hasFilterListing || mediatools.SupportsFFmpegFilter(bin, "freezedetect") {
				vf += ",freezedetect=n=-60dB:d=1.0"
			}
			if opts.detectScenes {
				vf = fmt.Sprintf("trim=duration=%s,%s,select='gt(scene,%s)*lt(selected_n,%d)',showinfo",
					mediaSeconds(args.EndMs-args.StartMs),
					vf,
					strconv.FormatFloat(opts.sceneThreshold, 'f', -1, 64),
					maxMediaSceneCuts,
				)
			}
			command = append(command, "-vf", vf)
		}
		if facts.HasAudio {
			af := fmt.Sprintf("volumedetect,silencedetect=noise=%sdB:d=%s",
				strconv.FormatFloat(opts.silenceNoiseDB, 'f', -1, 64),
				mediaSeconds(int64(opts.silenceMinMs)),
			)
			if !hasFilterListing || mediatools.SupportsFFmpegFilter(bin, "ebur128") {
				af += ",ebur128=peak=true:framelog=quiet"
			}
			command = append(command, "-af", af)
		}
		output, err := mediaCommand(ctx, bin, append(command, "-f", "null", "-")...)
		if err != nil {
			return MediaResult{}, err
		}
		logText := string(output)
		result.BlackIntervals, result.MeanDB, result.PeakDB = parseMediaChecks(logText, args.StartMs)
		if facts.HasVideo {
			result.FreezeIntervals = parseMediaFreeze(logText, args.StartMs, args.EndMs)
		}
		if facts.HasVideo && opts.detectScenes {
			result.SceneCutsMs = parseMediaSceneCuts(logText, args.StartMs, args.EndMs, maxMediaSceneCuts)
			result.SceneDetection = &MediaSceneDetection{Threshold: opts.sceneThreshold, TimestampKind: "source_time"}
		}
		if facts.HasAudio {
			result.SilenceIntervals = parseMediaSilence(logText, args.StartMs, args.EndMs)
			result.SilenceDetection = &MediaSilenceDetection{NoiseDB: opts.silenceNoiseDB, MinimumDurationMs: int64(opts.silenceMinMs), TimestampKind: "source_time"}
			result.LoudnessLUFS, result.TruePeakDBFS = parseMediaLoudness(logText)
		}
		result.Note = "客观测量：黑屏、静帧或静音可能是有意设计；存在音轨不代表有声音；音量与集成响度不能判断声音内容。静音、静帧与切点均限定在本次请求内，以原素材时间表示，仅供排查冻帧/停顿与镜头切点，不是词时间戳；裁剪或审片后仍需实际听看确认。"
		return result, nil
	}
	mode := args.Mode
	if mode == "" || operation == "media.overview" {
		mode = "frames"
	}
	if operation == "media.overview" && !facts.HasVideo {
		return result, nil
	}
	if mode == "frames" {
		return p.extractVideoFrames(ctx, bin, operation, args, result, maxMediaPartBytes)
	}
	if mode != "video" && mode != "audio" {
		return MediaResult{}, InvalidArg("invalid_media_mode", "mode 必须是 frames、video 或 audio")
	}
	if mode == "audio" && !facts.HasAudio {
		return MediaResult{}, InvalidArg("media_no_audio", "这个素材没有音轨")
	}
	if mode == "video" && !facts.HasVideo {
		return MediaResult{}, InvalidArg("media_no_video", "这个素材没有画面")
	}
	mime, output := "video/mp4", filepath.Join(dir, "clip.mp4")
	command := []string{"-nostdin", "-v", "error", "-i", input, "-ss", mediaSeconds(args.StartMs), "-t", mediaSeconds(args.EndMs - args.StartMs)}
	if mode == "audio" {
		mime, output = "audio/wav", filepath.Join(dir, "clip.wav")
		command = append(command, "-vn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le")
	} else {
		if !mediatools.SupportsH264Encode(bin) {
			return MediaResult{}, PreconditionFailed("media_tool_unavailable", "本机媒体编码器缺少 H.264 视频编码支持", nil)
		}
		command = append(command, "-vf", "scale=640:-2")
		command = append(command, mediatools.PreferredH264VideoArgs(bin, "fast", "27", "1500k", "2500k")...)
		command = append(command, "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart")
	}
	if _, err := mediaCommand(ctx, bin, append(command, "-fs", strconv.FormatInt(maxMediaPartBytes+1, 10), "-y", output)...); err != nil {
		return MediaResult{}, err
	}
	part, err := mediaFilePart(output, "media", mime, result.Source)
	if err != nil {
		return MediaResult{}, err
	}
	result.Content = append(result.Content, part)
	return result, nil
}

func mediaSeconds(ms int64) string { return fmt.Sprintf("%.3f", float64(ms)/1000) }

type limitedMediaLog struct{ data []byte }

func (b *limitedMediaLog) Write(p []byte) (int, error) {
	n := len(p)
	if len(b.data)+n > 1<<20 {
		return 0, fmt.Errorf("media output limit")
	}
	b.data = append(b.data, p...)
	return n, nil
}

func mediaCommand(ctx context.Context, bin string, args ...string) ([]byte, error) {
	safeArgs := make([]string, 0, len(args)+4)
	for i := 0; i < len(args); i++ {
		if args[i] == "-i" && (i < 2 || args[i-2] != "-protocol_whitelist") {
			safeArgs = append(safeArgs, "-protocol_whitelist", "file,pipe")
		}
		safeArgs = append(safeArgs, args[i])
	}
	cmd := exec.CommandContext(ctx, bin, safeArgs...)
	mediatools.HideConsole(cmd)
	var log limitedMediaLog
	cmd.Stdout = &log
	cmd.Stderr = &log
	if err := cmd.Run(); err != nil {
		return nil, PreconditionFailed("media_processing_failed", "媒体处理失败或超时，请缩小检查区间后重试", nil)
	}
	return log.data, nil
}

func mediaFilePart(file, kind, mime string, source MediaSource) (MediaPart, error) {
	stat, err := os.Stat(file)
	if err != nil || stat.Size() == 0 {
		return MediaPart{}, PreconditionFailed("media_processing_failed", "媒体处理未产生有效内容", nil)
	}
	if stat.Size() > maxMediaPartBytes {
		return MediaPart{}, PreconditionFailed("media_part_too_large", "片段过大，请缩小检查区间", nil)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return MediaPart{}, PreconditionFailed("media_processing_failed", "媒体处理结果无法读取", nil)
	}
	hash := sha256.Sum256(data)
	return MediaPart{Type: kind, MimeType: mime, Data: base64.StdEncoding.EncodeToString(data), SHA256: hex.EncodeToString(hash[:]), Source: source}, nil
}

func selfContainedMedia(path string) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	buf := make([]byte, 12)
	n, _ := file.Read(buf)
	buf = buf[:n]
	for _, magic := range [][]byte{{0xff, 0xd8, 0xff}, {0x89, 'P', 'N', 'G'}, []byte("GIF8"), []byte("II*\x00"), []byte("MM\x00*"), []byte("BM"), {0x1a, 0x45, 0xdf, 0xa3}, []byte("OggS"), []byte("fLaC"), []byte("ID3")} {
		if len(buf) >= len(magic) && string(buf[:len(magic)]) == string(magic) {
			return true
		}
	}
	return (len(buf) >= 12 && ((string(buf[4:8]) == "ftyp") || (string(buf[:4]) == "RIFF" && (string(buf[8:12]) == "WAVE" || string(buf[8:12]) == "WEBP")))) || (len(buf) >= 2 && buf[0] == 0xff && buf[1]&0xe0 == 0xe0)
}

var mediaBlackPattern = regexp.MustCompile(`black_start:([\d.]+) black_end:([\d.]+) black_duration:([\d.]+)`)
var mediaFreezePattern = regexp.MustCompile(`freeze_(start|end):\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)`)
var mediaVolumePattern = regexp.MustCompile(`(mean|max)_volume: ([-\d.]+) dB`)
var mediaLoudnessIntegratedPattern = regexp.MustCompile(`(?m)^\s*I:\s*([-+]?\d+(?:\.\d+)?)\s*LUFS\b`)
var mediaLoudnessPeakPattern = regexp.MustCompile(`(?m)^\s*Peak:\s*([-+]?\d+(?:\.\d+)?)\s*dBFS\b`)
var mediaSilencePattern = regexp.MustCompile(`silence_(start|end):\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)`)
var mediaSceneCutPattern = regexp.MustCompile(`\[(?:Parsed_)?showinfo[^\]]*\][^\r\n]*\bpts_time:\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)`)

func parseMediaSceneCuts(log string, startMs, endMs int64, maxCuts int) []int64 {
	if maxCuts <= 0 {
		return nil
	}
	cuts := make([]int64, 0, 16)
	for _, match := range mediaSceneCutPattern.FindAllStringSubmatch(log, -1) {
		seconds, err := strconv.ParseFloat(match[1], 64)
		if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
			continue
		}
		at := startMs + int64(math.Round(seconds*1000))
		if at < startMs || at > endMs {
			continue
		}
		cuts = append(cuts, at)
	}
	if len(cuts) == 0 {
		return nil
	}
	slices.Sort(cuts)
	cuts = slices.Compact(cuts)
	if len(cuts) > maxCuts {
		cuts = cuts[:maxCuts]
	}
	return cuts
}

func parseMediaIntervals(pattern *regexp.Regexp, log string, startMs, endMs int64, round bool) []MediaInterval {
	intervals := []MediaInterval{}
	start := int64(-1)
	appendInterval := func(from, to int64) {
		if from < startMs {
			from = startMs
		}
		if to > endMs {
			to = endMs
		}
		if to > from {
			intervals = append(intervals, MediaInterval{from, to})
		}
	}
	for _, match := range pattern.FindAllStringSubmatch(log, -1) {
		seconds, err := strconv.ParseFloat(match[2], 64)
		if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
			continue
		}
		if seconds < 0 {
			seconds = 0
		}
		if maximum := float64(endMs-startMs) / 1000; seconds > maximum {
			seconds = maximum
		}
		// FFmpeg processes a seeked interval with local timestamps. Clamp any
		// decoder padding to the authorized requested source interval.
		offset := int64(seconds * 1000)
		if round {
			offset = int64(math.Round(seconds * 1000))
		}
		at := startMs + offset
		if at < startMs {
			at = startMs
		}
		if match[1] == "start" {
			if start < 0 {
				start = at
			}
		} else {
			if start < 0 {
				start = startMs
			}
			appendInterval(start, at)
			start = -1
		}
	}
	// Some decoders omit the final end event; a reported start has already met
	// FFmpeg's minimum duration, so close it at the request end.
	if start >= 0 {
		appendInterval(start, endMs)
	}
	return intervals
}

func parseMediaSilence(log string, startMs, endMs int64) []MediaInterval {
	return parseMediaIntervals(mediaSilencePattern, log, startMs, endMs, false)
}

func parseMediaChecks(log string, startMs int64) ([]MediaInterval, *float64, *float64) {
	intervals := []MediaInterval{}
	for _, match := range mediaBlackPattern.FindAllStringSubmatch(log, -1) {
		start, _ := strconv.ParseFloat(match[1], 64)
		end, _ := strconv.ParseFloat(match[2], 64)
		intervals = append(intervals, MediaInterval{startMs + int64(start*1000), startMs + int64(end*1000)})
	}
	var mean, peak *float64
	for _, match := range mediaVolumePattern.FindAllStringSubmatch(log, -1) {
		value, err := strconv.ParseFloat(match[2], 64)
		if err == nil {
			if match[1] == "mean" {
				mean = &value
			} else {
				peak = &value
			}
		}
	}
	return intervals, mean, peak
}

func parseMediaFreeze(log string, startMs, endMs int64) []MediaInterval {
	intervals := parseMediaIntervals(mediaFreezePattern, log, startMs, endMs, true)
	if len(intervals) == 0 {
		return nil
	}
	return intervals
}

func parseMediaLoudness(log string) (*float64, *float64) {
	var lufs, peak *float64
	if matches := mediaLoudnessIntegratedPattern.FindAllStringSubmatch(log, -1); len(matches) > 0 {
		if v, err := strconv.ParseFloat(matches[len(matches)-1][1], 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) {
			lufs = &v
		}
	}
	if matches := mediaLoudnessPeakPattern.FindAllStringSubmatch(log, -1); len(matches) > 0 {
		if v, err := strconv.ParseFloat(matches[len(matches)-1][1], 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) {
			peak = &v
		}
	}
	return lufs, peak
}
