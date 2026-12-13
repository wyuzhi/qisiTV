package assistantpersonalization

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	AssistantDirName          = "assistant"
	AgentsFileName            = "AGENTS.md"
	PromptsDirName            = "prompts"
	MaxInstructionsBytes      = 16 * 1024
	MaxPromptBodyBytes        = 32 * 1024
	MaxPromptFileBytes        = MaxPromptBodyBytes + 1024
	MaxPromptTemplates        = 64
	MaxPromptDescriptionRunes = 160
)

var (
	// ErrValidation marks user-input or path-safety validation errors (HTTP 400).
	ErrValidation = errors.New("invalid assistant personalization")
	// ErrNotFound marks missing prompt template errors (HTTP 404).
	ErrNotFound = errors.New("assistant prompt template not found")
	// ErrConflict marks duplicate prompt template creation or truncated-source protection (HTTP 409).
	ErrConflict = errors.New("assistant prompt template conflict")

	writeSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	readSlugPattern  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
	reservedNames    = map[string]bool{
		"skill": true,
	}
)

type validationError struct{ msg string }

func (e validationError) Error() string { return e.msg }
func (e validationError) Unwrap() error { return ErrValidation }

func validationErr(msg string) error { return validationError{msg: msg} }

type conflictError struct{ msg string }

func (e conflictError) Error() string { return e.msg }
func (e conflictError) Unwrap() error { return ErrConflict }

func conflictErr(msg string) error { return conflictError{msg: msg} }

// PromptTemplate represents one BeefTV-scoped slash prompt template stored in
// <dataDir>/assistant/prompts/<name>.md.
type PromptTemplate struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Content     string `json:"content"`
	Truncated   bool   `json:"truncated,omitempty"`
	UpdatedAt   string `json:"updatedAt,omitempty"`
}

// Snapshot is the read model returned to the settings UI and slash menu.
type Snapshot struct {
	Directory             string           `json:"directory"`
	AgentsFile            string           `json:"agentsFile"`
	PromptsDir            string           `json:"promptsDir"`
	Instructions          string           `json:"instructions"`
	InstructionsTruncated bool             `json:"instructionsTruncated,omitempty"`
	InstructionsError     string           `json:"instructionsError,omitempty"`
	InstructionsMaxBytes  int              `json:"instructionsMaxBytes"`
	Prompts               []PromptTemplate `json:"prompts"`
	MaxPrompts            int              `json:"maxPrompts"`
	PromptMaxBytes        int              `json:"promptMaxBytes"`
}

// Service owns jailed read/write access to <dataDir>/assistant/AGENTS.md and
// <dataDir>/assistant/prompts/*.md. It never traverses parent directories or $HOME.
type Service struct {
	mu      sync.Mutex
	dataDir string
}

func NewService(dataDir string) *Service {
	return &Service{dataDir: strings.TrimSpace(dataDir)}
}

func (s *Service) pathsLocked() (rootDir, agentsFile, promptsDir string, err error) {
	if s == nil || s.dataDir == "" {
		return "", "", "", errors.New("工作区数据目录未就绪")
	}
	base := filepath.Clean(s.dataDir)
	rootDir = filepath.Join(base, AssistantDirName)
	agentsFile = filepath.Join(rootDir, AgentsFileName)
	promptsDir = filepath.Join(rootDir, PromptsDirName)
	return rootDir, agentsFile, promptsDir, nil
}

// EnsureDir creates <dataDir>/assistant and <dataDir>/assistant/prompts if missing
// and returns the clean directory path for opening in the OS file manager.
func (s *Service) EnsureDir() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	rootDir, _, promptsDir, err := s.pathsLocked()
	if err != nil {
		return "", err
	}
	if err := ensureSafeDir(rootDir); err != nil {
		return "", err
	}
	if err := ensureSafeDir(promptsDir); err != nil {
		return "", err
	}
	return rootDir, nil
}

// Get reads the current AGENTS.md instructions and prompts/*.md templates.
func (s *Service) Get() (Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapshotLocked()
}

// SaveInstructions validates and atomically writes <dataDir>/assistant/AGENTS.md.
// Passing an empty/whitespace-only string deletes AGENTS.md if it exists.
// Refuses to overwrite an existing oversized AGENTS.md to prevent silent tail data loss.
func (s *Service) SaveInstructions(raw string) (Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	normalized, err := validateTextPayload(raw, MaxInstructionsBytes, "个性化说明")
	if err != nil {
		return Snapshot{}, err
	}
	rootDir, agentsFile, _, err := s.pathsLocked()
	if err != nil {
		return Snapshot{}, err
	}
	if err := verifyDirNotSymlinkIfExists(rootDir); err != nil {
		return Snapshot{}, err
	}
	if existingInfo, statErr := os.Lstat(agentsFile); statErr == nil {
		if existingInfo.Mode()&os.ModeSymlink != 0 || !existingInfo.Mode().IsRegular() {
			return Snapshot{}, validationErr("不支持写入符号链接或非普通文件")
		}
		if existingInfo.Size() > MaxInstructionsBytes {
			return Snapshot{}, conflictErr(fmt.Sprintf("本地 AGENTS.md 当前超过 %d KB 上限，请先打开配置文件夹精简后再在界面编辑，避免丢失后半段内容", MaxInstructionsBytes/1024))
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return Snapshot{}, statErr
	}

	if strings.TrimSpace(normalized) == "" {
		if err := removeSafeRegularFile(rootDir, agentsFile); err != nil {
			return Snapshot{}, err
		}
		return s.snapshotLocked()
	}
	if err := ensureSafeDir(rootDir); err != nil {
		return Snapshot{}, err
	}
	if err := atomicWriteFile(rootDir, agentsFile, []byte(normalized)); err != nil {
		return Snapshot{}, err
	}
	return s.snapshotLocked()
}

// ValidateInstructionsInput validates AGENTS.md content without mutating disk.
func ValidateInstructionsInput(content string) error {
	_, err := validateTextPayload(content, MaxInstructionsBytes, "自定义助手说明")
	return err
}

// ValidatePromptInput validates a prompt's name, description, and serialized body size without mutating disk.
func ValidatePromptInput(name, description, content string) (string, error) {
	cleanName, err := validateWritePromptName(name)
	if err != nil {
		return "", err
	}
	cleanDesc, err := validateDescription(description)
	if err != nil {
		return "", err
	}
	cleanContent, err := validateTextPayload(content, MaxPromptBodyBytes, "快捷指令内容")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(cleanContent) == "" {
		return "", validationErr("请填写快捷指令内容")
	}
	serialized := formatPromptMarkdown(cleanDesc, cleanContent)
	if len(serialized) > MaxPromptFileBytes {
		return "", validationErr(fmt.Sprintf("快捷指令文件不能超过 %d KB", MaxPromptBodyBytes/1024))
	}
	return cleanName, nil
}

// SavePrompt validates and atomically writes <dataDir>/assistant/prompts/<name>.md.
// When overwrite is false and a case-insensitive match already exists, returns ErrConflict.
func (s *Service) SavePrompt(name, description, content string, overwrite bool) (Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	cleanName, err := validateWritePromptName(name)
	if err != nil {
		return Snapshot{}, err
	}
	cleanDesc, err := validateDescription(description)
	if err != nil {
		return Snapshot{}, err
	}
	cleanContent, err := validateTextPayload(content, MaxPromptBodyBytes, "快捷指令内容")
	if err != nil {
		return Snapshot{}, err
	}
	if strings.TrimSpace(cleanContent) == "" {
		return Snapshot{}, validationErr("请填写快捷指令内容")
	}
	serialized := formatPromptMarkdown(cleanDesc, cleanContent)
	if len(serialized) > MaxPromptFileBytes {
		return Snapshot{}, validationErr(fmt.Sprintf("快捷指令文件不能超过 %d KB", MaxPromptBodyBytes/1024))
	}

	rootDir, _, promptsDir, err := s.pathsLocked()
	if err != nil {
		return Snapshot{}, err
	}
	if err := ensureSafeDir(rootDir); err != nil {
		return Snapshot{}, err
	}
	if err := ensureSafeDir(promptsDir); err != nil {
		return Snapshot{}, err
	}

	target := filepath.Join(promptsDir, cleanName+".md")
	if err := rejectSymlinkOrNonRegular(target); err != nil {
		return Snapshot{}, err
	}

	scanned, err := scanPromptFilesLocked(promptsDir)
	if err != nil {
		return Snapshot{}, err
	}
	var matched []scannedPromptFile
	for _, entry := range scanned {
		if strings.EqualFold(entry.stem, cleanName) {
			matched = append(matched, entry)
		}
	}
	if len(matched) > 0 {
		if !overwrite {
			return Snapshot{}, conflictErr(fmt.Sprintf("快捷指令 /%s 已存在，请换一个名称或直接编辑已有指令", cleanName))
		}
		for _, m := range matched {
			if m.size > MaxPromptFileBytes {
				return Snapshot{}, conflictErr(fmt.Sprintf("本地 %s 当前超过 %d KB 上限，请先打开配置文件夹精简后再编辑，避免丢失尾部内容", m.fileName, MaxPromptBodyBytes/1024))
			}
		}
	} else if len(scanned) >= MaxPromptTemplates {
		return Snapshot{}, validationErr(fmt.Sprintf("快捷指令数量已达上限（最多 %d 个）", MaxPromptTemplates))
	}

	if err := atomicWriteFile(promptsDir, target, []byte(serialized)); err != nil {
		return Snapshot{}, err
	}
	// Clean up case-variant files (e.g., Storyboard.MD -> storyboard.md) only after the new file is safely on disk
	// and confirmed not to refer to the same inode on case-insensitive filesystems.
	if newInfo, statErr := os.Lstat(target); statErr == nil {
		for _, m := range matched {
			if m.fileName == cleanName+".md" {
				continue
			}
			oldPath := filepath.Join(promptsDir, m.fileName)
			oldInfo, oldErr := os.Lstat(oldPath)
			if oldErr != nil || oldInfo.Mode()&os.ModeSymlink != 0 || !oldInfo.Mode().IsRegular() {
				continue
			}
			if !os.SameFile(oldInfo, newInfo) {
				_ = os.Remove(oldPath)
			}
		}
	}
	return s.snapshotLocked()
}

// DeletePrompt removes the matching <dataDir>/assistant/prompts/<name>.md (or case-variant .MD).
func (s *Service) DeletePrompt(name string) (Snapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	cleanName := strings.TrimSpace(name)
	if !readSlugPattern.MatchString(cleanName) || reservedNames[strings.ToLower(cleanName)] {
		return Snapshot{}, validationErr("快捷指令名称无效")
	}
	rootDir, _, promptsDir, err := s.pathsLocked()
	if err != nil {
		return Snapshot{}, err
	}
	if err := verifyDirNotSymlinkIfExists(rootDir); err != nil {
		return Snapshot{}, err
	}
	if err := verifyDirNotSymlinkIfExists(promptsDir); err != nil {
		return Snapshot{}, err
	}

	scanned, err := scanPromptFilesLocked(promptsDir)
	if err != nil {
		return Snapshot{}, err
	}
	var targetPath string
	// Prefer exact stem match, then fall back to case-insensitive stem match.
	for _, entry := range scanned {
		if entry.stem == cleanName {
			targetPath = filepath.Join(promptsDir, entry.fileName)
			break
		}
	}
	if targetPath == "" {
		for _, entry := range scanned {
			if strings.EqualFold(entry.stem, cleanName) {
				targetPath = filepath.Join(promptsDir, entry.fileName)
				break
			}
		}
	}
	if targetPath == "" {
		return Snapshot{}, ErrNotFound
	}
	info, err := os.Lstat(targetPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Snapshot{}, ErrNotFound
		}
		return Snapshot{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return Snapshot{}, validationErr("不支持操作非普通文件或符号链接")
	}
	if err := os.Remove(targetPath); err != nil {
		return Snapshot{}, err
	}
	return s.snapshotLocked()
}

func (s *Service) snapshotLocked() (Snapshot, error) {
	rootDir, agentsFile, promptsDir, err := s.pathsLocked()
	if err != nil {
		return Snapshot{}, err
	}
	snap := Snapshot{
		Directory:            rootDir,
		AgentsFile:           agentsFile,
		PromptsDir:           promptsDir,
		InstructionsMaxBytes: MaxInstructionsBytes,
		Prompts:              []PromptTemplate{},
		MaxPrompts:           MaxPromptTemplates,
		PromptMaxBytes:       MaxPromptBodyBytes,
	}
	if err := verifyDirNotSymlinkIfExists(rootDir); err != nil {
		return Snapshot{}, err
	}
	instructions, truncated, readErr := readBoundedRegularFile(agentsFile, MaxInstructionsBytes)
	if readErr != nil {
		// Decouple a single unsafe AGENTS.md (e.g., symlink) from the rest of the snapshot
		// so prompts/*.md remain readable and editable.
		if errors.Is(readErr, ErrValidation) {
			snap.InstructionsError = readErr.Error()
		} else {
			return Snapshot{}, readErr
		}
	} else {
		snap.Instructions = instructions
		snap.InstructionsTruncated = truncated
	}

	prompts, err := s.listPromptsLocked(promptsDir)
	if err != nil {
		return Snapshot{}, err
	}
	snap.Prompts = prompts
	return snap, nil
}

type scannedPromptFile struct {
	fileName string
	stem     string
	modTime  time.Time
	size     int64
}

func scanPromptFilesLocked(promptsDir string) ([]scannedPromptFile, error) {
	if err := verifyDirNotSymlinkIfExists(promptsDir); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(promptsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	files := make([]scannedPromptFile, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		fileName := entry.Name()
		if !strings.HasSuffix(strings.ToLower(fileName), ".md") {
			continue
		}
		stem := fileName[:len(fileName)-3]
		if !readSlugPattern.MatchString(stem) || reservedNames[strings.ToLower(stem)] {
			continue
		}
		fullPath := filepath.Join(promptsDir, fileName)
		info, lstatErr := os.Lstat(fullPath)
		if lstatErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		files = append(files, scannedPromptFile{
			fileName: fileName,
			stem:     stem,
			modTime:  info.ModTime().UTC(),
			size:     info.Size(),
		})
	}
	sort.Slice(files, func(i, j int) bool {
		li, lj := strings.ToLower(files[i].stem), strings.ToLower(files[j].stem)
		if li != lj {
			return li < lj
		}
		return files[i].fileName < files[j].fileName
	})
	return files, nil
}

func (s *Service) listPromptsLocked(promptsDir string) ([]PromptTemplate, error) {
	scanned, err := scanPromptFilesLocked(promptsDir)
	if err != nil {
		return nil, err
	}
	result := make([]PromptTemplate, 0, min(len(scanned), MaxPromptTemplates))
	for _, entry := range scanned {
		fullPath := filepath.Join(promptsDir, entry.fileName)
		raw, truncated, readErr := readBoundedRegularFile(fullPath, MaxPromptFileBytes)
		if readErr != nil {
			continue
		}
		desc, body := parsePromptMarkdown(raw)
		if strings.TrimSpace(body) == "" {
			continue
		}
		result = append(result, PromptTemplate{
			Name:        entry.stem,
			Description: desc,
			Content:     body,
			Truncated:   truncated,
			UpdatedAt:   entry.modTime.Format(time.RFC3339),
		})
		if len(result) >= MaxPromptTemplates {
			break
		}
	}
	return result, nil
}

func validateWritePromptName(raw string) (string, error) {
	name := strings.ToLower(strings.TrimSpace(raw))
	name = strings.TrimPrefix(name, "/")
	if !writeSlugPattern.MatchString(name) {
		return "", validationErr("指令名称仅支持小写字母、数字、- 和 _，且需以字母或数字开头（最多 64 字符）")
	}
	if reservedNames[name] {
		return "", validationErr("该指令名称为系统保留词，请换一个名称")
	}
	return name, nil
}

func validateDescription(raw string) (string, error) {
	trimmed := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(raw, "\r", " "), "\n", " "))
	if !utf8.ValidString(trimmed) || strings.ContainsRune(trimmed, 0) {
		return "", validationErr("说明包含非法字符")
	}
	if utf8.RuneCountInString(trimmed) > MaxPromptDescriptionRunes {
		return "", validationErr(fmt.Sprintf("说明不能超过 %d 个字符", MaxPromptDescriptionRunes))
	}
	return trimmed, nil
}

func validateTextPayload(raw string, maxBytes int, label string) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) {
		return "", validationErr(label + "必须是有效的 UTF-8 文本")
	}
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	if len(normalized) > maxBytes {
		return "", validationErr(fmt.Sprintf("%s不能超过 %d KB", label, maxBytes/1024))
	}
	return normalized, nil
}

// parsePromptMarkdown extracts an optional leading YAML frontmatter description
// and returns (description, body). Matches Pi's prompt-templates frontmatter shape.
func parsePromptMarkdown(raw string) (string, string) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return "", normalized
	}
	rest := normalized[len("---\n"):]
	idx := strings.Index(rest, "\n---")
	if idx < 0 {
		return "", normalized
	}
	header := rest[:idx]
	after := rest[idx+len("\n---"):]
	if after != "" && after[0] != '\n' {
		return "", normalized
	}
	body := strings.TrimLeft(after, "\n")
	description := ""
	for _, line := range strings.Split(header, "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "description:") {
			continue
		}
		val := strings.TrimSpace(strings.TrimPrefix(trimmed, "description:"))
		if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
			var decoded string
			if err := json.Unmarshal([]byte(val), &decoded); err == nil {
				val = decoded
			} else if unquoted, err := strconv.Unquote(val); err == nil {
				val = unquoted
			}
		} else if len(val) >= 2 && val[0] == '\'' && val[len(val)-1] == '\'' {
			val = strings.ReplaceAll(val[1:len(val)-1], "''", "'")
		}
		description = strings.TrimSpace(val)
		break
	}
	return description, body
}

func formatPromptMarkdown(description, body string) string {
	cleanBody := strings.TrimRight(body, "\n") + "\n"
	if description == "" {
		return cleanBody
	}
	encoded, err := json.Marshal(description)
	if err != nil {
		encoded = []byte(strconv.Quote(description))
	}
	return fmt.Sprintf("---\ndescription: %s\n---\n\n%s", string(encoded), cleanBody)
}

func ensureSafeDir(dir string) error {
	if err := verifyDirNotSymlinkIfExists(dir); err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return verifyDirNotSymlinkIfExists(dir)
}

func verifyDirNotSymlinkIfExists(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return validationErr("助手个性化目录不支持符号链接")
	}
	if !info.IsDir() {
		return validationErr("助手个性化路径被非目录文件占用")
	}
	return nil
}

func rejectSymlinkOrNonRegular(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return validationErr("不支持写入符号链接或非普通文件")
	}
	return nil
}

func removeSafeRegularFile(parentDir, path string) error {
	if err := verifyDirNotSymlinkIfExists(parentDir); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return validationErr("不支持删除符号链接或非普通文件")
	}
	return os.Remove(path)
}

func readBoundedRegularFile(path string, maxBytes int) (string, bool, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", false, validationErr("不支持读取符号链接文件")
	}
	if !info.Mode().IsRegular() {
		return "", false, validationErr("不支持读取非普通文件")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", false, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, int64(maxBytes)+1))
	if err != nil {
		return "", false, err
	}
	truncated := false
	if len(data) > maxBytes {
		data = truncateValidUTF8(data[:maxBytes])
		truncated = true
	}
	return strings.ReplaceAll(string(data), "\r\n", "\n"), truncated, nil
}

func truncateValidUTF8(b []byte) []byte {
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return b
}

func atomicWriteFile(dir, target string, data []byte) error {
	tmp, err := os.CreateTemp(dir, ".beeftv-personalization-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}
