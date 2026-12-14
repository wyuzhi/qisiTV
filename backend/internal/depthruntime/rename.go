package depthruntime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	runtimeStagePrefix  = ".depth-runtime-stage-"
	runtimeBackupPrefix = ".depth-runtime-backup-"
)

var (
	errRuntimePathLocked = errors.New("深度组件目录正被占用")

	// Escalating backoff (~20s total) for Windows AV / search indexer transient
	// locks immediately after extracting or downloading large executables/DLLs.
	renameRetryDelays = []time.Duration{
		100 * time.Millisecond,
		200 * time.Millisecond,
		300 * time.Millisecond,
		400 * time.Millisecond,
		500 * time.Millisecond,
		500 * time.Millisecond,
		500 * time.Millisecond,
		500 * time.Millisecond,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
		1 * time.Second,
	}

	rollbackRenameDelays = []time.Duration{
		100 * time.Millisecond,
		200 * time.Millisecond,
		300 * time.Millisecond,
		500 * time.Millisecond,
		1 * time.Second,
	}

	cleanupRetryDelays = []time.Duration{
		100 * time.Millisecond,
		200 * time.Millisecond,
		400 * time.Millisecond,
		800 * time.Millisecond,
	}

	// Testable hooks for deterministic cross-platform unit tests without real sleeps.
	renameFileFn         = os.Rename
	removeAllFn          = os.RemoveAll
	isRetryableRenameErr = isTransientRenameError
	sleepWithContextFn   = sleepWithContext
)

type runtimePathLockedError struct {
	reason string
	err    error
}

func (e *runtimePathLockedError) Error() string {
	const base = "深度组件目录正被 Windows 安全软件或其他程序占用，请关闭占用程序，或将组件目录加入安全软件排除项后重试"
	if e.reason == "" {
		return base
	}
	return fmt.Sprintf("%s（%s）", base, e.reason)
}

func (e *runtimePathLockedError) Unwrap() error {
	return e.err
}

func (e *runtimePathLockedError) Is(target error) bool {
	return target == errRuntimePathLocked
}

func sleepWithContext(ctx context.Context, delay time.Duration) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	if delay <= 0 {
		return nil
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	if ctx == nil {
		<-timer.C
		return nil
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return ctx.Err()
	}
}

func shortOSErrorReason(err error) string {
	if err == nil {
		return ""
	}
	var lockedErr *runtimePathLockedError
	if errors.As(err, &lockedErr) && lockedErr.reason != "" {
		return lockedErr.reason
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) && linkErr.Err != nil {
		return strings.TrimSpace(linkErr.Err.Error())
	}
	var pathErr *os.PathError
	if errors.As(err, &pathErr) && pathErr.Err != nil {
		return strings.TrimSpace(pathErr.Err.Error())
	}
	return strings.TrimSpace(err.Error())
}

func renameWithRetry(ctx context.Context, src, dst string) error {
	return renameWithRetryDelays(ctx, src, dst, renameRetryDelays)
}

func renameWithRetryDelays(ctx context.Context, src, dst string, delays []time.Duration) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var lastErr error
	for attempt := 0; ; attempt++ {
		err := renameFileFn(src, dst)
		if err == nil {
			return nil
		}
		if !isRetryableRenameErr(err) {
			return err
		}
		lastErr = err
		if attempt >= len(delays) {
			return &runtimePathLockedError{
				reason: shortOSErrorReason(lastErr),
				err:    lastErr,
			}
		}
		if sleepErr := sleepWithContextFn(ctx, delays[attempt]); sleepErr != nil {
			return sleepErr
		}
	}
}

func isRetryableRemoveError(err error) bool {
	return isRetryableRenameErr(err) || isTransientRemoveError(err)
}

func removeAllWithRetry(ctx context.Context, path string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var lastErr error
	for attempt := 0; ; attempt++ {
		err := removeAllFn(path)
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if !isRetryableRemoveError(err) {
			return err
		}
		lastErr = err
		if attempt >= len(cleanupRetryDelays) {
			return lastErr
		}
		if sleepErr := sleepWithContextFn(ctx, cleanupRetryDelays[attempt]); sleepErr != nil {
			return sleepErr
		}
	}
}

func bestEffortRemoveAll(ctx context.Context, path string) {
	if ctx != nil && ctx.Err() != nil {
		_ = removeAllFn(path)
		return
	}
	_ = removeAllWithRetry(ctx, path)
}

type windowsReplacePhase int

const (
	windowsReplaceDirect windowsReplacePhase = iota
	windowsReplaceBackup
	windowsReplaceSwap
	windowsReplaceRollbackFailed
)

func replaceWindowsPath(ctx context.Context, source, target string) (phase windowsReplacePhase, err error, restoreErr error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, statErr := os.Stat(target); errors.Is(statErr, os.ErrNotExist) {
		return windowsReplaceDirect, renameWithRetry(ctx, source, target), nil
	} else if statErr != nil {
		return windowsReplaceDirect, statErr, nil
	}
	backupDir, mkErr := os.MkdirTemp(filepath.Dir(target), runtimeBackupPrefix+"*")
	if mkErr != nil {
		return windowsReplaceDirect, mkErr, nil
	}
	backup := filepath.Join(backupDir, "previous")
	if err = renameWithRetry(ctx, target, backup); err != nil {
		bestEffortRemoveAll(ctx, backupDir)
		if ctx.Err() != nil {
			return windowsReplaceBackup, ctx.Err(), nil
		}
		return windowsReplaceBackup, err, nil
	}
	if err = renameWithRetry(ctx, source, target); err != nil {
		if restoreErr = renameWithRetryDelays(context.WithoutCancel(ctx), backup, target, rollbackRenameDelays); restoreErr != nil {
			return windowsReplaceRollbackFailed, err, restoreErr
		}
		bestEffortRemoveAll(ctx, backupDir)
		if ctx.Err() != nil {
			return windowsReplaceSwap, ctx.Err(), nil
		}
		return windowsReplaceSwap, err, nil
	}
	bestEffortRemoveAll(ctx, backupDir)
	return windowsReplaceDirect, nil, nil
}

func cleanupStaleRuntimeDirs(ctx context.Context, parentDir string) {
	if strings.TrimSpace(parentDir) == "" {
		return
	}
	entries, err := os.ReadDir(parentDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if ctx != nil && ctx.Err() != nil {
			return
		}
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasPrefix(name, runtimeStagePrefix) && !strings.HasPrefix(name, runtimeBackupPrefix) {
			continue
		}
		_ = removeAllWithRetry(ctx, filepath.Join(parentDir, name))
	}
}
