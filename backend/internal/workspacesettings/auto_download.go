package workspacesettings

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"

	"infinite-canvas/backend/internal/desktopstorage"
)

const (
	AutoDownloadConfigFileName     = "auto-download.json"
	DefaultAutoDownloadSubdirName  = "BeefTV"
	FallbackAutoDownloadProjectDir = "未命名项目"
	MaxAutoDownloadProjectDirBytes = 100
	MaxSaveFileNameBytes           = 180
	DefaultMaxBatchCollisionTries  = 200
)

type legacyAutoDownloadConfig struct {
	CustomDirectory string `json:"customDirectory,omitempty"`
}

// AutoDownloadInfo is the resolved auto-download directory status shared by
// desktop bindings, workspace HTTP routes, and built-in Agent tools.
type AutoDownloadInfo struct {
	Directory        string `json:"directory"`
	DefaultDirectory string `json:"defaultDirectory"`
	CustomDirectory  string `json:"customDirectory,omitempty"`
	Available        bool   `json:"available"`
}

// AutoDownloadSaveResult reports where an auto-downloaded media file landed.
type AutoDownloadSaveResult struct {
	SavedPath string `json:"savedPath"`
	Directory string `json:"directory"`
}

// ExpandUserPath expands a leading "~" or "~/" into the current user's home directory.
func ExpandUserPath(rawPath string) string {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return ""
	}
	if trimmed == "~" || strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
			if trimmed == "~" {
				return filepath.Clean(home)
			}
			return filepath.Join(home, trimmed[2:])
		}
	}
	return trimmed
}

// ValidateAutoDownloadCustomDirectory verifies that rawPath is an existing,
// safe, non-root directory that does not overlap the workspace data directory
// or sensitive OS/credential folders.
func ValidateAutoDownloadCustomDirectory(dataDir, rawPath string) (string, error) {
	return validateExistingCustomAutoDownloadDir(dataDir, rawPath, true)
}

func validateExistingCustomAutoDownloadDir(dataDir, rawPath string, expandTilde bool) (string, error) {
	candidate := strings.TrimSpace(rawPath)
	if expandTilde {
		candidate = ExpandUserPath(candidate)
	}
	cleanDir := filepath.Clean(strings.TrimSpace(candidate))
	if cleanDir == "" || cleanDir == "." || !filepath.IsAbs(cleanDir) {
		return "", validationErr("请选择有效的文件夹路径")
	}
	if filepath.Dir(cleanDir) == cleanDir {
		return "", validationErr("不能直接使用磁盘根目录，请在其下新建或选择一个子文件夹")
	}
	info, err := os.Stat(cleanDir)
	if err != nil || !info.IsDir() {
		return "", validationErr("所选保存文件夹不可用")
	}
	eval, evalErr := filepath.EvalSymlinks(cleanDir)
	if evalErr != nil || strings.TrimSpace(eval) == "" {
		return "", validationErr("无法解析所选保存文件夹的真实路径，请选择其他文件夹")
	}
	resolvedDir := filepath.Clean(eval)
	if filepath.Dir(resolvedDir) == resolvedDir {
		return "", validationErr("不能直接使用磁盘根目录，请在其下新建或选择一个子文件夹")
	}
	if overlapsWorkspaceDir(dataDir, cleanDir) || overlapsWorkspaceDir(dataDir, resolvedDir) {
		return "", validationErr("自动下载目录不能与工作区数据目录重叠，请选择其他文件夹")
	}
	if isForbiddenSystemOrCredentialDir(resolvedDir) || isForbiddenSystemOrCredentialDir(cleanDir) {
		return "", validationErr("不能将系统目录或凭据目录设为自动下载目录，请选择普通文件夹")
	}
	return cleanDir, nil
}

func overlapsWorkspaceDir(dataDir, target string) bool {
	trimmedDataDir := strings.TrimSpace(dataDir)
	if trimmedDataDir == "" {
		return false
	}
	overlaps, err := desktopstorage.Overlaps(trimmedDataDir, target)
	return err != nil || overlaps
}

func isCaseInsensitiveOS() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "windows"
}

func isForbiddenSystemOrCredentialDir(cleanDir string) bool {
	if cleanDir == "" {
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		cleanHome := filepath.Clean(home)
		homeCandidates := []string{cleanHome}
		if evalHome, evalErr := filepath.EvalSymlinks(cleanHome); evalErr == nil && strings.TrimSpace(evalHome) != "" {
			resolvedHome := filepath.Clean(evalHome)
			if resolvedHome != cleanHome {
				homeCandidates = append(homeCandidates, resolvedHome)
			}
		}
		for _, baseHome := range homeCandidates {
			for _, secretDir := range []string{".ssh", ".gnupg", ".aws", ".kube", ".config/gh", ".docker"} {
				blocked := filepath.Join(baseHome, filepath.FromSlash(secretDir))
				if pathEqualsOrUnder(cleanDir, blocked) {
					return true
				}
			}
		}
	}
	if runtime.GOOS == "windows" {
		for _, envVar := range []string{"SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"} {
			if val := strings.TrimSpace(os.Getenv(envVar)); val != "" {
				if pathEqualsOrUnder(cleanDir, val) {
					return true
				}
			}
		}
		return false
	}
	for _, sysDir := range []string{
		"/etc", "/private/etc", "/System", "/Library",
		"/usr", "/bin", "/sbin", "/proc", "/sys", "/boot", "/dev",
		"/var/db", "/var/root", "/private/var/db", "/private/var/root",
	} {
		if pathEqualsOrUnder(cleanDir, sysDir) {
			return true
		}
	}
	return false
}

func pathEqualsOrUnder(candidate, root string) bool {
	cleanCandidate := filepath.Clean(candidate)
	cleanRoot := filepath.Clean(root)
	if isCaseInsensitiveOS() {
		cleanCandidate = strings.ToLower(cleanCandidate)
		cleanRoot = strings.ToLower(cleanRoot)
	}
	if cleanCandidate == cleanRoot {
		return true
	}
	return strings.HasPrefix(cleanCandidate, cleanRoot+string(filepath.Separator))
}

// InspectAutoDownload computes the active directory and availability without
// creating any folders on disk.
func InspectAutoDownload(dataDir, baseDownloads, customDir string) AutoDownloadInfo {
	defaultDir := ""
	cleanBase := strings.TrimSpace(baseDownloads)
	if cleanBase != "" {
		defaultDir = filepath.Join(filepath.Clean(cleanBase), DefaultAutoDownloadSubdirName)
	}
	trimmedCustom := strings.TrimSpace(customDir)
	if trimmedCustom != "" {
		cleanCustom := filepath.Clean(trimmedCustom)
		validated, err := validateExistingCustomAutoDownloadDir(dataDir, cleanCustom, false)
		available := err == nil && validated != ""
		return AutoDownloadInfo{
			Directory:        cleanCustom,
			DefaultDirectory: defaultDir,
			CustomDirectory:  cleanCustom,
			Available:        available,
		}
	}
	available := false
	if cleanBase != "" {
		if info, statErr := os.Stat(cleanBase); statErr == nil && info.IsDir() {
			defaultSubdirOK := true
			if subInfo, subErr := os.Lstat(defaultDir); subErr == nil {
				defaultSubdirOK = subInfo.IsDir() && subInfo.Mode()&os.ModeSymlink == 0
			} else if !errors.Is(subErr, os.ErrNotExist) {
				defaultSubdirOK = false
			}
			available = defaultSubdirOK && !overlapsWorkspaceDir(dataDir, defaultDir)
		}
	}
	return AutoDownloadInfo{
		Directory:        defaultDir,
		DefaultDirectory: defaultDir,
		Available:        available,
	}
}

// EnsureAutoDownloadRootDirectory validates and ensures the active root
// directory exists and is safe to write into.
func EnsureAutoDownloadRootDirectory(dataDir, baseDownloads, customDir string) (string, error) {
	trimmedCustom := strings.TrimSpace(customDir)
	if trimmedCustom != "" {
		return validateExistingCustomAutoDownloadDir(dataDir, trimmedCustom, false)
	}

	cleanBase := strings.TrimSpace(baseDownloads)
	if cleanBase == "" {
		return "", errors.New("未找到系统默认下载目录，请在存储设置中手动指定自动下载目录")
	}
	cleanBase = filepath.Clean(cleanBase)
	baseInfo, err := os.Stat(cleanBase)
	if err != nil || !baseInfo.IsDir() {
		return "", errors.New("系统默认下载目录不可用，请在存储设置中手动指定自动下载目录")
	}
	defaultDir := filepath.Join(cleanBase, DefaultAutoDownloadSubdirName)
	if overlapsWorkspaceDir(dataDir, defaultDir) {
		return "", errors.New("默认自动下载目录与工作区数据目录重叠，请在存储设置中重新选择")
	}
	if err := EnsureSingleSafeSubdir(cleanBase, defaultDir); err != nil {
		return "", err
	}
	return defaultDir, nil
}

// EnsureAutoDownloadProjectDirectory ensures a sanitized single-level
// per-project subdirectory exists under rootDir.
func EnsureAutoDownloadProjectDirectory(rootDir, projectName string) (string, error) {
	folder := SanitizeAutoDownloadProjectFolder(projectName)
	projectDir := filepath.Join(rootDir, folder)
	if filepath.Dir(projectDir) != rootDir {
		return "", errors.New("无法创建项目素材文件夹")
	}
	if err := EnsureSingleSafeSubdir(rootDir, projectDir); err != nil {
		return "", err
	}
	return projectDir, nil
}

// EnsureSingleSafeSubdir ensures childDir is a direct real directory (not a symlink) under parentDir.
func EnsureSingleSafeSubdir(parentDir, childDir string) error {
	if filepath.Dir(childDir) != parentDir {
		return errors.New("无法创建目标文件夹")
	}
	info, err := os.Lstat(childDir)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return errors.New("目标路径已存在非文件夹项目，无法保存自动下载文件")
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return errors.New("无法访问自动下载目标文件夹")
	}
	if mkErr := os.Mkdir(childDir, 0o755); mkErr != nil {
		if errors.Is(mkErr, os.ErrExist) {
			recheck, statErr := os.Lstat(childDir)
			if statErr == nil && recheck.IsDir() && recheck.Mode()&os.ModeSymlink == 0 {
				return nil
			}
		}
		return errors.New("无法创建自动下载目标文件夹")
	}
	return nil
}

// SaveAutoDownloadedFile copies an owned media file exclusively into
// <rootDir>/<sanitized projectName>/<unique sanitized fileName>.
func SaveAutoDownloadedFile(rootDir, projectName, fileName string, maxCollisionTries int, copyExclusive func(destPath string) error) (AutoDownloadSaveResult, error) {
	if copyExclusive == nil {
		return AutoDownloadSaveResult{}, errors.New("无法写入自动下载目录")
	}
	projectDir, err := EnsureAutoDownloadProjectDirectory(rootDir, projectName)
	if err != nil {
		return AutoDownloadSaveResult{}, err
	}
	if maxCollisionTries <= 0 {
		maxCollisionTries = DefaultMaxBatchCollisionTries
	}
	sanitized := SanitizeSaveFileName(fileName)
	for suffix := 0; suffix < maxCollisionTries; suffix++ {
		candidate := sanitized
		if suffix > 0 {
			candidate = AppendUniqueSaveFileSuffix(sanitized, suffix)
		}
		dest := filepath.Join(projectDir, candidate)
		if filepath.Dir(dest) != projectDir {
			return AutoDownloadSaveResult{}, errors.New("无法写入自动下载目录")
		}
		writeErr := copyExclusive(dest)
		if errors.Is(writeErr, os.ErrExist) {
			continue
		}
		if writeErr != nil {
			return AutoDownloadSaveResult{}, writeErr
		}
		return AutoDownloadSaveResult{SavedPath: dest, Directory: projectDir}, nil
	}
	return AutoDownloadSaveResult{}, errors.New("目标文件夹内同名文件过多，请更换自动下载目录")
}

// SanitizeAutoDownloadProjectFolder produces a safe single-segment directory name.
func SanitizeAutoDownloadProjectFolder(projectName string) string {
	raw := strings.TrimSpace(strings.ReplaceAll(projectName, "\x00", ""))
	if raw == "" {
		return FallbackAutoDownloadProjectDir
	}
	var builder strings.Builder
	for _, r := range raw {
		if r < 32 || strings.ContainsRune(`\/:*?"<>|`, r) {
			builder.WriteByte('_')
			continue
		}
		builder.WriteRune(r)
	}
	cleaned := strings.Trim(builder.String(), " .")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return FallbackAutoDownloadProjectDir
	}
	cleaned = truncateToUTF8Bytes(cleaned, MaxAutoDownloadProjectDirBytes)
	cleaned = strings.Trim(cleaned, " .")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return FallbackAutoDownloadProjectDir
	}
	sanitized := SanitizeSaveFileNameWithFallbackStem(cleaned, FallbackAutoDownloadProjectDir)
	if sanitized == "" || sanitized == "." || sanitized == ".." {
		return FallbackAutoDownloadProjectDir
	}
	return sanitized
}

// SanitizeSaveFileName normalizes a suggested media file name safely across platforms.
func SanitizeSaveFileName(fileName string) string {
	return SanitizeSaveFileNameWithFallbackStem(fileName, "未命名媒体")
}

// SanitizeSaveFileNameWithFallbackStem normalizes a file name with a caller-supplied fallback stem.
func SanitizeSaveFileNameWithFallbackStem(fileName, fallbackStem string) string {
	fallbackStem = strings.TrimSpace(fallbackStem)
	if ext := filepath.Ext(fallbackStem); ext != "" {
		fallbackStem = strings.TrimSuffix(fallbackStem, ext)
	}
	if fallbackStem == "" {
		fallbackStem = "未命名媒体"
	}
	base := strings.TrimSpace(strings.ReplaceAll(fileName, "\x00", ""))
	if idx := strings.LastIndexAny(base, `/\`); idx >= 0 {
		base = base[idx+1:]
	}
	if base == "" || base == "." || base == ".." {
		return fallbackStem
	}
	var builder strings.Builder
	for _, r := range base {
		if r < 32 || unicode.IsControl(r) || strings.ContainsRune(`\/:*?"<>|`, r) {
			builder.WriteByte('_')
			continue
		}
		builder.WriteRune(r)
	}
	cleaned := strings.Trim(builder.String(), " .")
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return fallbackStem
	}
	if isWindowsReservedDeviceName(cleaned) {
		ext := filepath.Ext(cleaned)
		return limitSaveFileName(fallbackStem+ext, fallbackStem)
	}
	return limitSaveFileName(cleaned, fallbackStem)
}

// AppendUniqueSaveFileSuffix inserts " (<index>)" before the file extension.
func AppendUniqueSaveFileSuffix(sanitizedName string, index int) string {
	ext := filepath.Ext(sanitizedName)
	stem := strings.TrimSuffix(sanitizedName, ext)
	suffix := fmt.Sprintf(" (%d)", index)
	if stem == "" {
		stem = "未命名媒体"
	}
	budget := MaxSaveFileNameBytes - len(ext) - len(suffix)
	if budget > 0 && len(stem) > budget {
		stem = strings.TrimRight(truncateToUTF8Bytes(stem, budget), " .")
	}
	if stem == "" {
		stem = "未命名媒体"
	}
	return SanitizeSaveFileName(stem + suffix + ext)
}

func isWindowsReservedDeviceName(name string) bool {
	stem := name
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	switch strings.TrimSpace(strings.ToUpper(stem)) {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return true
	default:
		return false
	}
}

func limitSaveFileName(name, fallback string) string {
	if len(name) <= MaxSaveFileNameBytes {
		return name
	}
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	budget := MaxSaveFileNameBytes - len(ext)
	if budget < 1 {
		trimmed := strings.TrimRight(truncateToUTF8Bytes(name, MaxSaveFileNameBytes), " .")
		if trimmed == "" || isWindowsReservedDeviceName(trimmed) {
			return fallback
		}
		return trimmed
	}
	truncated := strings.TrimRight(truncateToUTF8Bytes(base, budget), " .")
	if truncated == "" || isWindowsReservedDeviceName(truncated) {
		return fallback + ext
	}
	return truncated + ext
}

func truncateToUTF8Bytes(value string, maxBytes int) string {
	if maxBytes <= 0 || value == "" {
		return ""
	}
	if len(value) <= maxBytes {
		return value
	}
	for maxBytes > 0 && !utf8.RuneStart(value[maxBytes]) {
		maxBytes--
	}
	return value[:maxBytes]
}

// ReadLegacyAutoDownloadCustomDir reads the customDirectory from legacy auto-download.json.
func ReadLegacyAutoDownloadCustomDir(dataDir string) (string, error) {
	trimmed := strings.TrimSpace(dataDir)
	if trimmed == "" {
		return "", errors.New("工作区目录尚未就绪")
	}
	path := filepath.Join(filepath.Clean(trimmed), AutoDownloadConfigFileName)
	body, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", errors.New("无法读取自动下载目录设置")
	}
	var cfg legacyAutoDownloadConfig
	if err := json.Unmarshal(body, &cfg); err != nil {
		return "", errors.New("自动下载目录设置文件已损坏，请重新选择或恢复默认")
	}
	return strings.TrimSpace(cfg.CustomDirectory), nil
}

// WriteLegacyAutoDownloadCustomDir keeps legacy auto-download.json in sync
// (and removes it when cleared back to default).
func WriteLegacyAutoDownloadCustomDir(dataDir, customDir string) error {
	trimmed := strings.TrimSpace(dataDir)
	if trimmed == "" {
		return errors.New("工作区目录尚未就绪")
	}
	path := filepath.Join(filepath.Clean(trimmed), AutoDownloadConfigFileName)
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return errors.New("无法保存自动下载目录设置")
	}
	if strings.TrimSpace(customDir) == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.New("无法恢复默认自动下载目录")
		}
		return nil
	}
	encoded, err := json.MarshalIndent(legacyAutoDownloadConfig{CustomDirectory: strings.TrimSpace(customDir)}, "", "  ")
	if err != nil {
		return errors.New("无法编码自动下载目录设置")
	}
	return writeAtomicJSONFile(path, ".auto-download-cfg-*", encoded)
}

func writeAtomicJSONFile(path, tmpPattern string, encoded []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, tmpPattern)
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(encoded); err != nil {
		return err
	}
	_ = tmp.Chmod(0o600)
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
