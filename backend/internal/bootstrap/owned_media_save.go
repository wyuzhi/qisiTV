package bootstrap

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"

	localasset "qisitv/backend/internal/asset"
	"qisitv/backend/internal/eagle"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/plugins"
	"qisitv/backend/internal/workspacesettings"
)

const MaxSaveFileNameBytes = 180

// Wails v2 JSON-unmarshals []byte from a base64 string. JS strings are UTF-16,
// so 32MiB raw is about 43MiB base64 and ~86MiB of string memory plus the
// original ArrayBuffer and the IPC copy. Larger caps still risk the WebView.
const MaxOwnedArtifactBytes = 32 << 20

func (r *Runtime) openOwnedResource(resourceID string) (*os.File, error) {
	if r == nil || r.service == nil {
		return nil, errors.New("本地后端尚未就绪")
	}
	id, err := sanitizeOwnedResourceID(resourceID)
	if err != nil {
		return nil, err
	}
	owner, err := r.service.LocalWorkspaceOwner()
	if err != nil {
		return nil, err
	}
	resource, err := r.service.Resource(owner.ID, id)
	if err != nil {
		return nil, errors.New("没有可导出的本机文件")
	}
	return openLocalOwnedResourceFile(resource, r.cfg.DataDir)
}

func (r *Runtime) CopyOwnedResourceTo(resourceID, destPath string) error {
	return r.CopyOwnedResourceToWithProgress(resourceID, destPath, nil)
}

func (r *Runtime) CopyOwnedResourceToWithProgress(resourceID, destPath string, onProgress func(loaded, total int64)) error {
	dest, err := sanitizeSaveDestination(destPath)
	if err != nil {
		return err
	}
	src, err := r.openOwnedResource(resourceID)
	if err != nil {
		return err
	}
	defer src.Close()
	if onProgress == nil {
		return writeOwnedFileAtomically(dest, src, src)
	}
	var total int64
	if info, statErr := src.Stat(); statErr == nil && info.Size() > 0 {
		total = info.Size()
	}
	onProgress(0, total)
	return writeOwnedFileWith(dest, src, func(writer io.Writer) error {
		pw := &progressCopyWriter{
			dst:          writer,
			total:        total,
			lastReported: 0,
			onProgress:   onProgress,
		}
		if _, copyErr := io.Copy(pw, src); copyErr != nil {
			return copyErr
		}
		pw.flush()
		return nil
	})
}

type progressCopyWriter struct {
	dst          io.Writer
	written      int64
	total        int64
	lastReported int64
	lastEmit     time.Time
	onProgress   func(loaded, total int64)
}

func (w *progressCopyWriter) Write(p []byte) (int, error) {
	n, err := w.dst.Write(p)
	if n > 0 {
		w.written += int64(n)
		now := time.Now()
		if w.lastEmit.IsZero() || now.Sub(w.lastEmit) >= 100*time.Millisecond {
			w.lastEmit = now
			w.lastReported = w.written
			w.onProgress(w.written, w.total)
		}
	}
	return n, err
}

func (w *progressCopyWriter) flush() {
	if w.onProgress != nil && w.written != w.lastReported {
		w.lastReported = w.written
		w.onProgress(w.written, w.total)
	}
}

// CopyOwnedResourceExclusive streams an owned local resource into a brand-new
// file opened with O_CREATE|O_EXCL so existing files or symlinks are never overwritten.
func (r *Runtime) CopyOwnedResourceExclusive(resourceID, destPath string) error {
	dest, err := sanitizeSaveDestination(destPath)
	if err != nil {
		return err
	}
	src, err := r.openOwnedResource(resourceID)
	if err != nil {
		return err
	}
	defer src.Close()
	return writeOwnedFileExclusive(dest, src)
}

func (r *Runtime) CopyEagleItemTo(baseURL, itemID, destPath string) error {
	if r == nil || r.service == nil {
		return errors.New("本地后端尚未就绪")
	}
	dest, err := sanitizeSaveDestination(destPath)
	if err != nil {
		return err
	}
	owner, err := r.service.LocalWorkspaceOwner()
	if err != nil {
		return err
	}
	if err := r.service.RequirePluginForUser(owner.ID, plugins.EagleAssetConnector); err != nil {
		if legacyErr := r.service.RequirePluginForUser(owner.ID, plugins.EagleAssetConnectorLegacy); legacyErr != nil {
			return err
		}
	}
	file, err := eagle.New().OpenFile(baseURL, itemID)
	if err != nil {
		return err
	}
	defer file.Body.Close()
	src, _ := file.Body.(*os.File)
	return writeOwnedFileAtomically(dest, file.Body, src)
}

func WriteOwnedArtifact(dest string, data []byte) error {
	if len(data) == 0 {
		return errors.New("没有可导出的文件")
	}
	if len(data) > MaxOwnedArtifactBytes {
		return errors.New("导出包太大，请减少所选内容后再导出")
	}
	dest, err := sanitizeSaveDestination(dest)
	if err != nil {
		return err
	}
	return writeOwnedFileAtomically(dest, bytes.NewReader(data), nil)
}

// WriteOwnedArtifactExclusive writes inline artifact bytes into a brand-new
// file opened with O_CREATE|O_EXCL so existing files or symlinks are never replaced.
func WriteOwnedArtifactExclusive(dest string, data []byte) error {
	if len(data) == 0 {
		return errors.New("没有可导出的文件")
	}
	if len(data) > MaxOwnedArtifactBytes {
		return errors.New("导出包太大，请减少所选内容后再导出")
	}
	dest, err := sanitizeSaveDestination(dest)
	if err != nil {
		return err
	}
	return writeOwnedFileExclusive(dest, bytes.NewReader(data))
}

func openLocalOwnedResourceFile(resource *model.Resource, dataDir string) (*os.File, error) {
	if resource == nil || resource.Provider != "local" || resource.Status != model.ResourceStatusReady {
		return nil, errors.New("没有可导出的本机文件")
	}
	return localasset.NewFileStore(dataDir).Open(resource.ObjectKey)
}

var linkOwnedFile = os.Link

func writeOwnedFileExclusive(dest string, body io.Reader) (returnErr error) {
	directory := filepath.Dir(dest)
	temporary, err := os.CreateTemp(directory, ".beeftv-save-*")
	if err != nil {
		return errors.New("无法写入所选位置")
	}
	temporaryPath := temporary.Name()
	defer func() {
		_ = temporary.Close()
		_ = os.Remove(temporaryPath)
	}()
	if err := temporary.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		return errors.New("无法写入所选位置")
	}
	if _, err := io.Copy(temporary, body); err != nil {
		return errors.New("无法写出文件")
	}
	if err := temporary.Sync(); err != nil {
		return errors.New("无法写出文件")
	}
	if err := temporary.Close(); err != nil {
		return errors.New("无法写出文件")
	}
	// os.Link atomically publishes the completed temp file only if dest does not exist
	// (no partial file on crash and no overwrite on collision).
	if err := linkOwnedFile(temporaryPath, dest); err == nil {
		return nil
	} else if errors.Is(err, os.ErrExist) {
		return os.ErrExist
	}
	// Filesystems without hard-link support (e.g. FAT32/exFAT removable drives) reserve
	// dest with O_CREATE|O_EXCL and atomically rename the already-synced temp over it.
	return publishTempToExclusiveDest(temporaryPath, dest)
}

func publishTempToExclusiveDest(tmpPath, dest string) error {
	reserved, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return os.ErrExist
		}
		return errors.New("无法写入所选位置")
	}
	if err := reserved.Close(); err != nil {
		_ = os.Remove(dest)
		return errors.New("无法写入所选位置")
	}
	if err := os.Rename(tmpPath, dest); err != nil {
		_ = os.Remove(dest)
		return errors.New("无法保存到所选位置")
	}
	return nil
}

func writeOwnedFileAtomically(dest string, body io.Reader, src *os.File) (returnErr error) {
	return writeOwnedFileWith(dest, src, func(writer io.Writer) error {
		_, err := io.Copy(writer, body)
		return err
	})
}

func writeOwnedFileWith(dest string, src *os.File, write func(io.Writer) error) (returnErr error) {
	if err := rejectSameFile(src, dest); err != nil {
		return err
	}
	directory := filepath.Dir(dest)
	temporary, err := os.CreateTemp(directory, ".qisitv-save-*")
	if err != nil {
		return errors.New("无法写入所选位置")
	}
	temporaryPath := temporary.Name()
	defer func() {
		if returnErr != nil {
			_ = temporary.Close()
			_ = os.Remove(temporaryPath)
		}
	}()
	if err := temporary.Chmod(0o600); err != nil && runtime.GOOS != "windows" {
		return errors.New("无法写入所选位置")
	}
	if err := write(temporary); err != nil {
		return errors.New("无法写出文件")
	}
	if err := temporary.Sync(); err != nil {
		return errors.New("无法写出文件")
	}
	if err := temporary.Close(); err != nil {
		return errors.New("无法写出文件")
	}
	if err := replaceFile(temporaryPath, dest); err != nil {
		return err
	}
	return nil
}

func rejectSameFile(src *os.File, dest string) error {
	if src == nil {
		return nil
	}
	destInfo, err := os.Stat(dest)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return errors.New("无法写入所选位置")
	}
	srcInfo, err := src.Stat()
	if err != nil {
		return errors.New("没有可导出的本机文件")
	}
	if os.SameFile(srcInfo, destInfo) {
		return errors.New("不能覆盖正在导出的原文件")
	}
	return nil
}

func replaceFile(tmpPath, dest string) error {
	// On Windows, os.Rename uses MoveFileEx with MOVEFILE_REPLACE_EXISTING
	// (Go 1.5+). Do not delete dest+suffix or swap through a sidecar: that can
	// erase an unrelated user file and leave dest missing if restore fails.
	if err := os.Rename(tmpPath, dest); err != nil {
		return errors.New("无法保存到所选位置")
	}
	return nil
}

func sanitizeOwnedResourceID(resourceID string) (string, error) {
	id := strings.TrimSpace(resourceID)
	if id == "" || len(id) > 128 {
		return "", errors.New("没有可导出的本机文件")
	}
	if strings.ContainsAny(id, "/\\:") || strings.Contains(id, "..") {
		return "", errors.New("没有可导出的本机文件")
	}
	for _, r := range id {
		if r < 33 || r > 126 || unicode.IsSpace(r) {
			return "", errors.New("没有可导出的本机文件")
		}
	}
	return id, nil
}

func SanitizeSaveFileName(name string) string {
	return workspacesettings.SanitizeSaveFileName(name)
}

func SanitizeSaveFileNameWithFallbackStem(name, fallbackStem string) string {
	return workspacesettings.SanitizeSaveFileNameWithFallbackStem(name, fallbackStem)
}

func AppendUniqueSaveFileSuffix(sanitizedName string, index int) string {
	return workspacesettings.AppendUniqueSaveFileSuffix(sanitizedName, index)
}

func sanitizeSaveDestination(destPath string) (string, error) {
	dest := strings.TrimSpace(destPath)
	if dest == "" {
		return "", errors.New("没有选择保存位置")
	}
	dest = filepath.Clean(dest)
	info, err := os.Stat(dest)
	if err == nil && info.IsDir() {
		return "", errors.New("保存位置不能是文件夹")
	}
	return dest, nil
}
