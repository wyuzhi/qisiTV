package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const stagedMediaDirPrefix = "beeftv-mcp-media-"
const stagedMediaStaleAge = 24 * time.Hour

// videoPartNote replaces video bytes when staging is unavailable.
const videoPartNote = "视频片段未附带：MCP 没有视频内容类型。看画面请用 mode=frames，看连续动作或听声音请用 media_review。"

const videoStagedNote = "MCP 协议不支持直接附带视频内容块，已将本段只读视频保存到 localFilePath（会话退出自动清理）；支持读取本地视频的客户端（如 Antigravity 的 read_file）可直接打开观看，否则请用 mode=frames 或 media_review。"

const maxStagedMediaFiles = 32

type mcpMediaPart struct {
	Type     string          `json:"type"`
	MimeType string          `json:"mimeType"`
	Data     string          `json:"data"`
	SHA256   string          `json:"sha256,omitempty"`
	Source   json.RawMessage `json:"source,omitempty"`
}

// mcpMediaStager writes validated media clip bytes from backend media operations
// into a private, session-scoped read-only directory so local external agents
// (such as Antigravity's read_file) can inspect native video/audio files that
// MCP content blocks cannot carry directly.
type mcpMediaStager struct {
	mu       sync.Mutex
	dir      string
	maxFiles int
	order    []string
	present  map[string]string
}

func newMCPMediaStager(maxFiles int) *mcpMediaStager {
	if maxFiles <= 0 {
		maxFiles = maxStagedMediaFiles
	}
	return &mcpMediaStager{
		maxFiles: maxFiles,
		present:  map[string]string{},
	}
}

func (s *mcpMediaStager) Stage(mimeType string, data []byte) (string, error) {
	if s == nil || len(data) == 0 {
		return "", nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dir == "" {
		sweepStaleStagedMediaDirs(os.TempDir(), stagedMediaStaleAge)
		dir, err := os.MkdirTemp("", stagedMediaDirPrefix+"*")
		if err != nil {
			return "", err
		}
		_ = os.Chmod(dir, 0o700)
		s.dir = dir
	}
	sum := sha256.Sum256(data)
	key := hex.EncodeToString(sum[:8]) + stagedMediaExt(mimeType)
	if existing, ok := s.present[key]; ok {
		if info, err := os.Stat(existing); err == nil && info.Mode().IsRegular() {
			return existing, nil
		}
		delete(s.present, key)
		s.removeFromOrderLocked(key)
	}
	target := filepath.Join(s.dir, key)
	tmp, err := os.CreateTemp(s.dir, ".tmp-*")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	_, writeErr := tmp.Write(data)
	closeErr := tmp.Close()
	if writeErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		if writeErr != nil {
			return "", writeErr
		}
		return "", closeErr
	}
	_ = os.Chmod(tmpPath, 0o400)
	_ = os.Chmod(target, 0o600)
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Chmod(tmpPath, 0o600)
		_ = os.Remove(tmpPath)
		return "", err
	}
	s.present[key] = target
	s.order = append(s.order, key)
	for len(s.order) > s.maxFiles {
		evictKey := s.order[0]
		s.order = s.order[1:]
		if p, ok := s.present[evictKey]; ok {
			_ = os.Chmod(p, 0o600)
			_ = os.Remove(p)
			delete(s.present, evictKey)
		}
	}
	return target, nil
}

func (s *mcpMediaStager) removeFromOrderLocked(key string) {
	for i, existing := range s.order {
		if existing == key {
			s.order = append(s.order[:i], s.order[i+1:]...)
			return
		}
	}
}

func sweepStaleStagedMediaDirs(parent string, maxAge time.Duration) {
	entries, err := os.ReadDir(parent)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), stagedMediaDirPrefix) {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		full := filepath.Join(parent, entry.Name())
		_ = filepath.WalkDir(full, func(path string, d os.DirEntry, walkErr error) error {
			if walkErr == nil && !d.IsDir() {
				_ = os.Chmod(path, 0o600)
			}
			return nil
		})
		_ = os.RemoveAll(full)
	}
}

func (s *mcpMediaStager) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dir == "" {
		return
	}
	for _, p := range s.present {
		_ = os.Chmod(p, 0o600)
	}
	_ = os.RemoveAll(s.dir)
	s.dir = ""
	s.order = nil
	s.present = map[string]string{}
}

func stagedMediaExt(mimeType string) string {
	base := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch base {
	case "video/mp4":
		return ".mp4"
	case "video/webm":
		return ".webm"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/mpeg", "audio/mp3":
		return ".mp3"
	case "audio/ogg":
		return ".ogg"
	case "audio/flac":
		return ".flac"
	default:
		return ".bin"
	}
}

// opToolContent turns a workspace operation response into MCP content.
// Media reads return base64 parts inside result.content; left in the JSON text
// an external agent cannot see the picture and the bytes fill its context, so
// images and audio become MCP blocks and the text keeps only the facts.
// When stager is provided, video (and audio) clips are also staged to a
// session-scoped read-only localFilePath so local agents can inspect video directly.
func opToolContent(raw json.RawMessage, stager *mcpMediaStager) []mcp.Content {
	plain := []mcp.Content{&mcp.TextContent{Text: string(raw)}}
	var envelope map[string]json.RawMessage
	if json.Unmarshal(raw, &envelope) != nil {
		return plain
	}
	var op string
	if json.Unmarshal(envelope["op"], &op) != nil || !strings.HasPrefix(op, "media.") {
		return plain
	}
	var result map[string]json.RawMessage
	if json.Unmarshal(envelope["result"], &result) != nil {
		return plain
	}
	var parts []mcpMediaPart
	if json.Unmarshal(result["content"], &parts) != nil || len(parts) == 0 {
		return plain
	}
	blocks := make([]mcp.Content, 0, len(parts))
	facts := make([]map[string]any, 0, len(parts))
	for _, part := range parts {
		fact := map[string]any{"type": part.Type, "mimeType": part.MimeType}
		if part.SHA256 != "" {
			fact["sha256"] = part.SHA256
		}
		if len(part.Source) > 0 {
			fact["source"] = part.Source
		}
		data, err := base64.StdEncoding.DecodeString(part.Data)
		switch {
		case err != nil || len(data) == 0:
			fact["note"] = "媒体数据无法解码，未附带"
		case strings.HasPrefix(part.MimeType, "image/"):
			blocks = append(blocks, &mcp.ImageContent{Data: data, MIMEType: part.MimeType})
			fact["attached"] = "image"
		case strings.HasPrefix(part.MimeType, "audio/"):
			blocks = append(blocks, &mcp.AudioContent{Data: data, MIMEType: part.MimeType})
			fact["attached"] = "audio"
			if staged, stageErr := stager.Stage(part.MimeType, data); stageErr == nil && staged != "" {
				fact["localFilePath"] = staged
			}
		case strings.HasPrefix(part.MimeType, "video/"):
			if staged, stageErr := stager.Stage(part.MimeType, data); stageErr == nil && staged != "" {
				fact["localFilePath"] = staged
				fact["note"] = videoStagedNote
			} else {
				fact["note"] = videoPartNote
			}
		default:
			fact["note"] = videoPartNote
		}
		facts = append(facts, fact)
	}
	encodedFacts, err := json.Marshal(facts)
	if err != nil {
		return plain
	}
	result["content"] = encodedFacts
	if envelope["result"], err = json.Marshal(result); err != nil {
		return plain
	}
	text, err := json.Marshal(envelope)
	if err != nil {
		return plain
	}
	return append([]mcp.Content{&mcp.TextContent{Text: string(text)}}, blocks...)
}
