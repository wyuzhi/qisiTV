package localmount

import (
	"context"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
)

type mediaKindSpec struct {
	kind     string
	mimeType string
}

var supportedMediaExtensions = map[string]mediaKindSpec{
	// Images
	".jpg":  {kind: "image", mimeType: "image/jpeg"},
	".jpeg": {kind: "image", mimeType: "image/jpeg"},
	".png":  {kind: "image", mimeType: "image/png"},
	".webp": {kind: "image", mimeType: "image/webp"},
	".gif":  {kind: "image", mimeType: "image/gif"},
	".bmp":  {kind: "image", mimeType: "image/bmp"},
	".tif":  {kind: "image", mimeType: "image/tiff"},
	".tiff": {kind: "image", mimeType: "image/tiff"},
	".avif": {kind: "image", mimeType: "image/avif"},
	".heic": {kind: "image", mimeType: "image/heic"},
	".heif": {kind: "image", mimeType: "image/heif"},
	// Videos
	".mp4":  {kind: "video", mimeType: "video/mp4"},
	".mov":  {kind: "video", mimeType: "video/quicktime"},
	".m4v":  {kind: "video", mimeType: "video/x-m4v"},
	".mkv":  {kind: "video", mimeType: "video/x-matroska"},
	".webm": {kind: "video", mimeType: "video/webm"},
	".avi":  {kind: "video", mimeType: "video/x-msvideo"},
	".ts":   {kind: "video", mimeType: "video/mp2t"},
	".mts":  {kind: "video", mimeType: "video/mp2t"},
	".mxf":  {kind: "video", mimeType: "application/mxf"},
	// Audio
	".mp3":  {kind: "audio", mimeType: "audio/mpeg"},
	".wav":  {kind: "audio", mimeType: "audio/wav"},
	".m4a":  {kind: "audio", mimeType: "audio/mp4"},
	".aac":  {kind: "audio", mimeType: "audio/aac"},
	".flac": {kind: "audio", mimeType: "audio/flac"},
	".ogg":  {kind: "audio", mimeType: "audio/ogg"},
	".opus": {kind: "audio", mimeType: "audio/opus"},
}

func isIgnoredEntryName(name string) bool {
	if name == "" || strings.HasPrefix(name, ".") {
		return true
	}
	switch strings.ToLower(name) {
	case "@eadir", "#recycle", "$recycle.bin", "system volume information", "node_modules":
		return true
	default:
		return false
	}
}

// crawlMediaDirectory performs a fast read-only ReadDir walk without following
// symlinks and without running ffprobe. Any directory enumeration failure aborts
// the crawl so previously indexed entries stay preserved.
func crawlMediaDirectory(ctx context.Context, mountID, rootPath string) ([]IndexedItem, error) {
	type dirTask struct {
		absPath string
		relDir  string
	}
	queue := []dirTask{{absPath: rootPath, relDir: ""}}
	items := make([]IndexedItem, 0, 128)

	for len(queue) > 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		cur := queue[0]
		queue = queue[1:]

		entries, err := os.ReadDir(cur.absPath)
		if err != nil {
			if cur.relDir == "" {
				return nil, fmt.Errorf("无法读取挂载目录: %w", err)
			}
			return nil, fmt.Errorf("无法读取子目录 %q: %w", cur.relDir, err)
		}

		for _, entry := range entries {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			name := entry.Name()
			if isIgnoredEntryName(name) {
				continue
			}
			// Default followSymlinks = false: skip symlinks to avoid loops & root escapes.
			if entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			if entry.IsDir() {
				nextRel := name
				if cur.relDir != "" {
					nextRel = cur.relDir + "/" + name
				}
				queue = append(queue, dirTask{
					absPath: filepath.Join(cur.absPath, name),
					relDir:  nextRel,
				})
				continue
			}
			ext := strings.ToLower(path.Ext(name))
			spec, supported := supportedMediaExtensions[ext]
			if !supported {
				continue
			}
			info, infoErr := entry.Info()
			if infoErr != nil || !info.Mode().IsRegular() {
				continue
			}
			relPath := name
			if cur.relDir != "" {
				relPath = cur.relDir + "/" + name
			}
			items = append(items, IndexedItem{
				MountID:   mountID,
				ItemID:    DeterministicItemID(relPath),
				RelPath:   relPath,
				RelDir:    cur.relDir,
				Name:      name,
				Ext:       ext,
				Kind:      spec.kind,
				MimeType:  spec.mimeType,
				SizeBytes: info.Size(),
				MtimeNs:   info.ModTime().UTC().UnixNano(),
			})
		}
	}
	return items, nil
}
