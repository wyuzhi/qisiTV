package localmount

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/mediatools"
	"infinite-canvas/backend/internal/model"

	_ "golang.org/x/image/webp"
)

type MaterializeOptions struct {
	AddToLibrary bool `json:"addToLibrary"`
}

type MaterializeResult struct {
	ResourceID   string `json:"resourceId"`
	StorageKey   string `json:"storageKey"`
	AssetID      string `json:"assetId,omitempty"`
	URL          string `json:"url"`
	Kind         string `json:"kind"`
	MimeType     string `json:"mimeType"`
	Title        string `json:"title"`
	Width        int    `json:"width,omitempty"`
	Height       int    `json:"height,omitempty"`
	DurationMs   int64  `json:"durationMs,omitempty"`
	HasAudio     bool   `json:"hasAudio,omitempty"`
	Size         int64  `json:"size"`
	Deduplicated bool   `json:"deduplicated"`
}

// MaterializeItem lazily copies a single read-only mounted file into BeefTV's
// canonical local Resource store with deterministic UploadKey deduplication.
// Source files in the mount directory are never modified.
func (s *Service) MaterializeItem(ctx context.Context, userID, mountID, itemID string, opts MaterializeOptions) (*MaterializeResult, error) {
	if s == nil || s.resources == nil {
		return nil, kernel.NewAppError(kernel.CodeUnavailable, "本地资源存储尚未就绪")
	}
	mount, item, err := s.GetItem(ctx, userID, mountID, itemID)
	if err != nil {
		return nil, err
	}
	file, info, resolved, err := s.OpenMountFileReadOnly(mount, item.RelPath)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	sizeBytes := info.Size()
	if sizeBytes <= 0 {
		return nil, kernel.BadAuthRequest("源文件内容为空，无法导入")
	}
	mtimeNs := info.ModTime().UTC().UnixNano()
	uploadKey := MaterializeUploadKey(mount.ID, item.RelPath, sizeBytes, mtimeNs)

	// Probe dimensions/duration on this single selected file (never during scan).
	width, height, durationMs, hasAudio := probeMaterializedFacts(ctx, file, resolved, item.Kind)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, errMountOffline()
	}

	res, deduplicated, err := s.resources.StoreLocalFileWithUploadKey(
		userID,
		item.Kind,
		item.Name,
		item.MimeType,
		sizeBytes,
		width,
		height,
		durationMs,
		&ctxReadSeeker{ctx: ctx, rs: file},
		uploadKey,
	)
	if err != nil {
		return nil, err
	}

	if res.Width > 0 {
		width = res.Width
	}
	if res.Height > 0 {
		height = res.Height
	}
	if res.DurationMs > 0 {
		durationMs = res.DurationMs
	}

	title := strings.TrimSuffix(item.Name, path.Ext(item.Name))
	if strings.TrimSpace(title) == "" {
		title = item.Name
	}
	storageKey := "resource:" + res.ID
	fileURL := "/api/resources/" + res.ID + "/file"
	mimeType := strings.TrimSpace(res.MimeType)
	if mimeType == "" {
		mimeType = item.MimeType
	}

	result := &MaterializeResult{
		ResourceID:   res.ID,
		StorageKey:   storageKey,
		URL:          fileURL,
		Kind:         item.Kind,
		MimeType:     mimeType,
		Title:        title,
		Width:        width,
		Height:       height,
		DurationMs:   durationMs,
		HasAudio:     hasAudio,
		Size:         res.Size,
		Deduplicated: deduplicated,
	}

	if opts.AddToLibrary && s.library != nil {
		assetID, upsertErr := s.upsertLibraryAsset(userID, mount, item, res, title, fileURL, storageKey, mimeType, width, height, durationMs, hasAudio)
		if upsertErr != nil {
			return nil, upsertErr
		}
		result.AssetID = assetID
	}
	return result, nil
}

// MaterializeUploadKey builds the deterministic dedupe key incorporating mount,
// relative path, file size, and nanosecond mtime so unchanged files reuse the
// same canonical Resource while modified files materialize cleanly as new ones.
func MaterializeUploadKey(mountID, relPath string, sizeBytes, mtimeNs int64) string {
	raw := strings.Join([]string{
		mountID,
		relPath,
		strconv.FormatInt(sizeBytes, 10),
		strconv.FormatInt(mtimeNs, 10),
	}, "\x00")
	digest := sha256.Sum256([]byte(raw))
	return "localmount:" + hex.EncodeToString(digest[:])
}

func probeMaterializedFacts(ctx context.Context, opened *os.File, resolvedPath, kind string) (width, height int, durationMs int64, hasAudio bool) {
	if kind == "image" && opened != nil {
		cfg, _, cfgErr := image.DecodeConfig(opened)
		_, _ = opened.Seek(0, io.SeekStart)
		if cfgErr == nil && cfg.Width > 0 && cfg.Height > 0 {
			return cfg.Width, cfg.Height, 0, false
		}
	}
	facts, err := mediatools.ProbeLocal(ctx, resolvedPath)
	if err != nil {
		return 0, 0, 0, kind == "audio"
	}
	w, h := facts.DisplayDimensions()
	return w, h, facts.DurationMs, facts.HasAudio
}

func (s *Service) upsertLibraryAsset(
	userID string,
	mount *model.LocalMount,
	item *IndexedItem,
	res *model.Resource,
	title string,
	fileURL string,
	storageKey string,
	mimeType string,
	width int,
	height int,
	durationMs int64,
	hasAudio bool,
) (string, error) {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	// Deterministic asset ID tied to the canonical resource so repeated imports
	// from the same mounted file stay idempotent without duplicating library cards.
	assetID := "lm-" + res.ID
	var data map[string]any
	switch item.Kind {
	case "image":
		data = map[string]any{
			"dataUrl":    fileURL,
			"storageKey": storageKey,
			"width":      max(0, width),
			"height":     max(0, height),
			"bytes":      res.Size,
			"mimeType":   mimeType,
		}
	case "video":
		data = map[string]any{
			"url":        fileURL,
			"storageKey": storageKey,
			"width":      max(0, width),
			"height":     max(0, height),
			"durationMs": max(int64(0), durationMs),
			"hasAudio":   hasAudio,
			"bytes":      res.Size,
			"mimeType":   mimeType,
		}
	case "audio":
		data = map[string]any{
			"url":        fileURL,
			"storageKey": storageKey,
			"durationMs": max(int64(0), durationMs),
			"bytes":      res.Size,
			"mimeType":   mimeType,
		}
	default:
		return "", fmt.Errorf("不支持导入该类型素材: %s", item.Kind)
	}

	coverURL := ""
	if item.Kind == "image" {
		coverURL = fileURL
	}
	doc := map[string]any{
		"id":        assetID,
		"kind":      item.Kind,
		"category":  string(model.AssetCategoryMaterial),
		"status":    string(model.AssetVersionStatusConfirmed),
		"title":     title,
		"coverUrl":  coverURL,
		"source":    "本地挂载",
		"tags":      []string{},
		"data":      data,
		"createdAt": now,
		"updatedAt": now,
		"metadata": map[string]any{
			"localMountId":   mount.ID,
			"localMountName": mount.Name,
			"localRelPath":   item.RelPath,
			"savedToLibrary": true,
		},
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", err
	}
	summary, err := s.library.UpsertUserAsset(userID, raw)
	if err != nil {
		return "", err
	}
	return summary.ID, nil
}

// ctxReadSeeker checks ctx.Err() on every Read/Seek so cancelled large-file
// copies from slow NAS mounts abort promptly instead of continuing in background.
type ctxReadSeeker struct {
	ctx context.Context
	rs  io.ReadSeeker
}

func (r *ctxReadSeeker) Read(p []byte) (int, error) {
	if r.ctx != nil {
		if err := r.ctx.Err(); err != nil {
			return 0, err
		}
	}
	return r.rs.Read(p)
}

func (r *ctxReadSeeker) Seek(offset int64, whence int) (int64, error) {
	if r.ctx != nil {
		if err := r.ctx.Err(); err != nil {
			return 0, err
		}
	}
	return r.rs.Seek(offset, whence)
}
