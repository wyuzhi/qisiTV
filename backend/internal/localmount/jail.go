package localmount

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// CanonicalizeMountRoot validates a user-chosen local or NAS directory path,
// canonicalizes symlinks, and rejects OS roots, sensitive system directories,
// and any ancestor/descendant overlap with forbiddenRoots (such as BeefTV's own dataDir).
func CanonicalizeMountRoot(rawPath string, forbiddenRoots []string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return "", errInvalidMountRoot("请选择有效的本地目录或 NAS 路径")
	}
	if !filepath.IsAbs(trimmed) && !isValidUNCSharePath(trimmed) {
		return "", errInvalidMountRoot("挂载路径必须是绝对路径或有效网络共享路径")
	}
	if isBareUNCWithoutShare(trimmed) {
		return "", errInvalidMountRoot("网络共享路径必须至少包含主机与共享名（例如 \\\\server\\share）")
	}
	cleaned := filepath.Clean(trimmed)
	if isOSRootPath(cleaned) {
		return "", errInvalidMountRoot("不能直接挂载系统根目录或整个磁盘根路径，请选择具体素材文件夹")
	}
	info, err := os.Stat(cleaned)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errInvalidMountRoot("所选目录不存在或尚未连接")
		}
		return "", errInvalidMountRoot("无法访问所选目录，请检查磁盘或权限设置")
	}
	if !info.IsDir() {
		return "", errInvalidMountRoot("所选路径不是文件夹")
	}
	resolved, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return "", errInvalidMountRoot("无法解析所选目录路径")
	}
	resolved = filepath.Clean(resolved)
	if !filepath.IsAbs(resolved) && !isValidUNCSharePath(resolved) {
		return "", errInvalidMountRoot("挂载路径解析结果不是有效绝对路径")
	}
	if isOSRootPath(resolved) {
		return "", errInvalidMountRoot("不能直接挂载系统根目录或整个磁盘根路径，请选择具体素材文件夹")
	}
	resolvedInfo, err := os.Stat(resolved)
	if err != nil || !resolvedInfo.IsDir() {
		return "", errInvalidMountRoot("所选目录不可访问")
	}
	if err := validateCanonicalRootPolicy(resolved, forbiddenRoots, nil, false); err != nil {
		return "", err
	}
	return resolved, nil
}

// ValidateStoredMountRoot re-validates a persisted canonical mount root before any
// scan, preview, stream, or materialize access. It fails closed if the root was
// swapped with a symlink, moved across roots, overlaps forbiddenRoots, or fell
// outside server allowedRoots.
func ValidateStoredMountRoot(storedRoot string, forbiddenRoots, allowedRoots []string, enforceAllowlist bool) (string, error) {
	trimmed := strings.TrimSpace(storedRoot)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return "", errMountOffline()
	}
	if !filepath.IsAbs(trimmed) && !isValidUNCSharePath(trimmed) {
		return "", errInvalidMountRoot("挂载根目录路径无效，已拒绝访问")
	}
	cleanRoot := filepath.Clean(trimmed)
	if isOSRootPath(cleanRoot) {
		return "", errInvalidMountRoot("挂载根目录不允许指向系统根路径")
	}
	lstat, err := os.Lstat(cleanRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errMountOffline()
		}
		return "", errMountOffline()
	}
	if lstat.Mode()&os.ModeSymlink != 0 || !lstat.IsDir() {
		return "", errInvalidMountRoot("挂载根目录已变更为符号链接或非目录，已拒绝访问")
	}
	resolved, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return "", errMountOffline()
	}
	resolved = filepath.Clean(resolved)
	if (!filepath.IsAbs(resolved) && !isValidUNCSharePath(resolved)) || isOSRootPath(resolved) {
		return "", errInvalidMountRoot("挂载根目录解析结果无效，已拒绝访问")
	}
	// Require exact canonical match against storedRoot so renaming the mount dir
	// (or an ancestor) and swapping in a symlink pointing elsewhere fails closed.
	if !pathsEqual(cleanRoot, resolved) {
		return "", errInvalidMountRoot("挂载根目录真实指向已变更，已拒绝访问")
	}
	if err := validateCanonicalRootPolicy(resolved, forbiddenRoots, allowedRoots, enforceAllowlist); err != nil {
		return "", err
	}
	return resolved, nil
}

func validateCanonicalRootPolicy(resolved string, forbiddenRoots, allowedRoots []string, enforceAllowlist bool) error {
	for _, forbidden := range forbiddenRoots {
		f := canonicalizeBestEffort(forbidden)
		if f == "" {
			continue
		}
		if SameMountRoot(resolved, f) || isWithinRoot(f, resolved) || isWithinRoot(resolved, f) {
			return errInvalidMountRoot("不能挂载 BeefTV 工作区数据目录或其上下级目录")
		}
	}
	if isSensitiveSystemDir(resolved) {
		return errInvalidMountRoot("出于安全限制，不允许挂载系统目录或凭据目录")
	}
	if enforceAllowlist {
		if len(allowedRoots) == 0 || !IsWithinAllowedRoots(resolved, allowedRoots) {
			return errLocalMountDisabled("该目录不在 CANVAS_LOCAL_MOUNT_ROOTS 允许范围内")
		}
	}
	return nil
}

// SameMountRoot reports whether two directory paths refer to the same mount root.
// Comparisons are case-insensitive on Windows and macOS.
func SameMountRoot(a, b string) bool {
	ca := strings.TrimSpace(a)
	cb := strings.TrimSpace(b)
	if ca == "" || cb == "" {
		return false
	}
	ca = filepath.Clean(ca)
	cb = filepath.Clean(cb)
	if pathsEqual(ca, cb) {
		return true
	}
	ra := canonicalizeBestEffort(ca)
	rb := canonicalizeBestEffort(cb)
	return ra != "" && rb != "" && pathsEqual(ra, rb)
}

// ResolveReadOnlyFile resolves a POSIX-normalized relative path inside rootPath,
// ensuring no traversal, no symlink escapes, and that the target is a regular file.
func ResolveReadOnlyFile(rootPath, relPath string) (string, error) {
	cleanRel, err := ValidateRelPath(relPath)
	if err != nil {
		return "", err
	}
	root := strings.TrimSpace(rootPath)
	if root == "" {
		return "", errMountOffline()
	}
	cleanRoot := filepath.Clean(root)
	rootLstat, statErr := os.Lstat(cleanRoot)
	if statErr != nil {
		return "", errMountOffline()
	}
	if rootLstat.Mode()&os.ModeSymlink != 0 || !rootLstat.IsDir() {
		return "", errInvalidMountRoot("挂载根目录已变更为符号链接或非目录，已拒绝访问")
	}
	realRoot, evalErr := filepath.EvalSymlinks(cleanRoot)
	if evalErr != nil {
		return "", errMountOffline()
	}
	realRoot = filepath.Clean(realRoot)
	if !pathsEqual(cleanRoot, realRoot) {
		return "", errInvalidMountRoot("挂载根目录真实指向已变更，已拒绝访问")
	}

	candidate := filepath.Join(realRoot, filepath.FromSlash(cleanRel))
	lstat, lstatErr := os.Lstat(candidate)
	if lstatErr != nil {
		if errors.Is(lstatErr, os.ErrNotExist) {
			return "", errFileNotFound()
		}
		return "", errMountOffline()
	}
	// Never follow symlinks when reading mounted user directories.
	if lstat.Mode()&os.ModeSymlink != 0 {
		return "", errInvalidRelPath()
	}
	resolved, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errFileNotFound()
		}
		return "", errInvalidRelPath()
	}
	resolved = filepath.Clean(resolved)
	if !isWithinRoot(realRoot, resolved) || pathsEqual(realRoot, resolved) {
		return "", errInvalidRelPath()
	}
	info, err := os.Stat(resolved)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errFileNotFound()
		}
		return "", errInvalidRelPath()
	}
	if !info.Mode().IsRegular() {
		return "", errInvalidRelPath()
	}
	return resolved, nil
}

// ValidateRelPath verifies a POSIX slash-separated relative path without traversal.
func ValidateRelPath(relPath string) (string, error) {
	if relPath == "" || strings.ContainsRune(relPath, 0) || strings.ContainsRune(relPath, '\\') {
		return "", errInvalidRelPath()
	}
	if strings.HasPrefix(relPath, "/") || strings.HasSuffix(relPath, "/") {
		return "", errInvalidRelPath()
	}
	parts := strings.Split(relPath, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return "", errInvalidRelPath()
		}
	}
	native := filepath.FromSlash(relPath)
	if !filepath.IsLocal(native) {
		return "", errInvalidRelPath()
	}
	return relPath, nil
}

// ParseAllowedRoots parses filepath.SplitList(raw) (typically CANVAS_LOCAL_MOUNT_ROOTS).
func ParseAllowedRoots(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	parts := filepath.SplitList(raw)
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// IsWithinAllowedRoots checks whether canonicalPath sits inside at least one
// configured server allowlist root.
func IsWithinAllowedRoots(canonicalPath string, allowedRoots []string) bool {
	if canonicalPath == "" || len(allowedRoots) == 0 {
		return false
	}
	target := canonicalizeBestEffort(canonicalPath)
	if target == "" {
		return false
	}
	for _, allowed := range allowedRoots {
		canon := canonicalizeBestEffort(allowed)
		if canon == "" {
			continue
		}
		if SameMountRoot(canon, target) || isWithinRoot(canon, target) {
			return true
		}
	}
	return false
}

// isValidUNCSharePath matches Windows UNC share paths like \\server\share or \\server\share\sub
// strictly on Windows; Unix platforms never treat leading backslashes as UNC paths.
func isValidUNCSharePath(p string) bool {
	return isUNCSharePathForOS(runtime.GOOS, p)
}

func isUNCSharePathForOS(goos, p string) bool {
	if goos != "windows" {
		return false
	}
	if !strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `\\\`) {
		return false
	}
	rest := strings.TrimPrefix(p, `\\`)
	// Reject Win32 device / extended namespaces like \\?\Volume{...} or \\.\PhysicalDrive0
	if strings.HasPrefix(rest, `?\`) || strings.HasPrefix(rest, `.\`) {
		return false
	}
	parts := strings.Split(strings.TrimRight(rest, `\`), `\`)
	return len(parts) >= 2 && strings.TrimSpace(parts[0]) != "" && strings.TrimSpace(parts[1]) != ""
}

func isBareUNCWithoutShare(p string) bool {
	return runtime.GOOS == "windows" && strings.HasPrefix(p, `\\`) && !isValidUNCSharePath(p)
}

// isOSRootPath rejects Unix "/", Windows drive roots ("C:\", "C:/"), and bare UNC prefixes,
// while explicitly permitting valid Windows UNC share roots ("\\server\share") on Windows.
func isOSRootPath(p string) bool {
	return isOSRootPathForOS(runtime.GOOS, p)
}

func isOSRootPathForOS(goos, p string) bool {
	p = strings.TrimSpace(p)
	if p == "" || p == "/" || p == `\` {
		return true
	}
	if isUNCSharePathForOS(goos, p) {
		return false
	}
	if goos == "windows" && strings.HasPrefix(p, `\\`) {
		return true
	}
	// Windows drive root check works consistently across OSes for cross-platform tests.
	if len(p) == 2 && isASCIIAlpha(p[0]) && p[1] == ':' {
		return true
	}
	if len(p) == 3 && isASCIIAlpha(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/') {
		return true
	}
	return filepath.Dir(p) == p
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func pathsEqual(a, b string) bool {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func isWithinRoot(root, candidate string) bool {
	if pathsEqual(root, candidate) {
		return true
	}
	// Normalize case on case-insensitive filesystems before filepath.Rel.
	r, c := root, candidate
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		r = strings.ToLower(r)
		c = strings.ToLower(c)
	}
	rel, err := filepath.Rel(r, c)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func canonicalizeBestEffort(path string) string {
	path = strings.TrimSpace(path)
	if path == "" {
		return ""
	}
	cleaned := filepath.Clean(path)
	probe := cleaned
	var missing []string
	for {
		resolved, err := filepath.EvalSymlinks(probe)
		if err == nil {
			for i := len(missing) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, missing[i])
			}
			return filepath.Clean(resolved)
		}
		if !errors.Is(err, os.ErrNotExist) {
			return cleaned
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return cleaned
		}
		missing = append(missing, filepath.Base(probe))
		probe = parent
	}
}

func isSensitiveSystemDir(canonicalPath string) bool {
	exactOnly := []string{"/Users", "/home", "/Library", "/var", "/private", "/private/var", "/usr", `C:\Users`}
	if sysDrive := strings.TrimSpace(os.Getenv("SystemDrive")); sysDrive != "" {
		exactOnly = append(exactOnly, sysDrive+`\Users`)
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		parent := filepath.Dir(canonicalizeBestEffort(home))
		if parent != "" && !isOSRootPath(parent) {
			exactOnly = append(exactOnly, parent)
		}
	}
	for _, dir := range exactOnly {
		if pathsEqual(canonicalPath, dir) {
			return true
		}
	}
	subtreeForbidden := []string{
		"/etc",
		"/private/etc",
		"/System",
		"/Library/Keychains",
		"/private/var/db",
		"/proc",
		"/sys",
		"/dev",
		"/sbin",
		"/usr/sbin",
		"/boot",
		"/root",
		`C:\Windows`,
		`C:\Program Files`,
		`C:\Program Files (x86)`,
		`C:\ProgramData`,
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		cleanHome := canonicalizeBestEffort(home)
		for _, sub := range []string{
			".ssh",
			".gnupg",
			".aws",
			".kube",
			filepath.Join("Library", "Keychains"),
			filepath.Join("Library", "Cookies"),
		} {
			subtreeForbidden = append(subtreeForbidden, filepath.Join(cleanHome, sub))
		}
	}
	if windir := strings.TrimSpace(os.Getenv("WINDIR")); windir != "" {
		subtreeForbidden = append(subtreeForbidden, canonicalizeBestEffort(windir))
	}
	for _, forbidden := range subtreeForbidden {
		canon := canonicalizeBestEffort(forbidden)
		if canon == "" {
			continue
		}
		if isWithinRoot(canon, canonicalPath) {
			return true
		}
	}
	return false
}
