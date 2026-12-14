package depthruntime

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func withRenameHooks(
	t *testing.T,
	rename func(src, dst string) error,
	retryable func(error) bool,
	sleep func(context.Context, time.Duration) error,
) {
	t.Helper()
	origRename := renameFileFn
	origRetryable := isRetryableRenameErr
	origSleep := sleepWithContextFn
	t.Cleanup(func() {
		renameFileFn = origRename
		isRetryableRenameErr = origRetryable
		sleepWithContextFn = origSleep
	})
	if rename != nil {
		renameFileFn = rename
	}
	if retryable != nil {
		isRetryableRenameErr = retryable
	}
	if sleep != nil {
		sleepWithContextFn = sleep
	}
}

func withRemoveHooks(
	t *testing.T,
	removeAll func(path string) error,
	retryable func(error) bool,
	sleep func(context.Context, time.Duration) error,
) {
	t.Helper()
	origRemove := removeAllFn
	origRetryable := isRetryableRenameErr
	origSleep := sleepWithContextFn
	t.Cleanup(func() {
		removeAllFn = origRemove
		isRetryableRenameErr = origRetryable
		sleepWithContextFn = origSleep
	})
	if removeAll != nil {
		removeAllFn = removeAll
	}
	if retryable != nil {
		isRetryableRenameErr = retryable
	}
	if sleep != nil {
		sleepWithContextFn = sleep
	}
}

func TestRenameRetryScheduleCoversTwentySecondsAndEscalates(t *testing.T) {
	var total time.Duration
	for i, delay := range renameRetryDelays {
		if delay <= 0 {
			t.Fatalf("delay[%d] = %v, want > 0", i, delay)
		}
		if i > 0 && delay < renameRetryDelays[i-1] {
			t.Fatalf("delays not monotonic at %d: %v < %v", i, delay, renameRetryDelays[i-1])
		}
		total += delay
	}
	if total < 18*time.Second || total > 25*time.Second {
		t.Fatalf("total rename retry window = %v, want ~20s", total)
	}
}

func TestRenameWithRetrySucceedsAfterTransientFailures(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, runtimeStagePrefix+"123")
	dst := filepath.Join(dir, "cuda")
	if err := os.Mkdir(src, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "python.exe"), []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}

	errAccessDenied := errors.New("Access is denied.")
	errSharingViolation := errors.New("The process cannot access the file because it is being used by another process.")
	transientErrors := []error{
		&os.LinkError{Op: "rename", Old: src, New: dst, Err: errAccessDenied},
		&os.LinkError{Op: "rename", Old: src, New: dst, Err: errSharingViolation},
		&os.LinkError{Op: "rename", Old: src, New: dst, Err: errAccessDenied},
		&os.LinkError{Op: "rename", Old: src, New: dst, Err: errSharingViolation},
		&os.LinkError{Op: "rename", Old: src, New: dst, Err: errAccessDenied},
	}

	attempts := 0
	var sleeps []time.Duration
	withRenameHooks(t,
		func(oldpath, newpath string) error {
			attempts++
			if attempts <= len(transientErrors) {
				return transientErrors[attempts-1]
			}
			return os.Rename(oldpath, newpath)
		},
		func(err error) bool {
			return errors.Is(err, errAccessDenied) || errors.Is(err, errSharingViolation)
		},
		func(ctx context.Context, delay time.Duration) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			sleeps = append(sleeps, delay)
			return nil
		},
	)

	if err := renameWithRetry(context.Background(), src, dst); err != nil {
		t.Fatalf("renameWithRetry failed: %v", err)
	}
	if attempts != len(transientErrors)+1 {
		t.Fatalf("attempts = %d, want %d", attempts, len(transientErrors)+1)
	}
	wantSleeps := renameRetryDelays[:len(transientErrors)]
	if !reflect.DeepEqual(sleeps, wantSleeps) {
		t.Fatalf("sleeps = %v, want %v", sleeps, wantSleeps)
	}
	if pathExists(src) || !pathExists(filepath.Join(dst, "python.exe")) {
		t.Fatalf("rename did not move stage to dst cleanly")
	}
}

func TestRenameWithRetryDoesNotRetryNonTransientError(t *testing.T) {
	attempts := 0
	sleeps := 0
	withRenameHooks(t,
		func(oldpath, newpath string) error {
			attempts++
			return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: os.ErrNotExist}
		},
		func(err error) bool { return errors.Is(err, os.ErrPermission) },
		func(ctx context.Context, delay time.Duration) error {
			sleeps++
			return nil
		},
	)

	err := renameWithRetry(context.Background(), "missing", "target")
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("err = %v, want os.ErrNotExist", err)
	}
	if attempts != 1 || sleeps != 0 {
		t.Fatalf("attempts=%d sleeps=%d, want 1/0", attempts, sleeps)
	}
}

func TestRenameWithRetryStopsImmediatelyOnContextCancel(t *testing.T) {
	t.Run("already canceled", func(t *testing.T) {
		attempts := 0
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				attempts++
				return os.ErrPermission
			},
			func(err error) bool { return true },
			nil,
		)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		err := renameWithRetry(ctx, "src", "dst")
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if attempts != 0 {
			t.Fatalf("attempts = %d, want 0", attempts)
		}
	})

	t.Run("canceled while waiting for backoff", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		attempts := 0
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				attempts++
				// Cancel right after first transient failure while real sleepWithContext is used.
				go func() {
					time.Sleep(5 * time.Millisecond)
					cancel()
				}()
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: os.ErrPermission}
			},
			func(err error) bool { return errors.Is(err, os.ErrPermission) },
			sleepWithContext,
		)
		start := time.Now()
		err := renameWithRetryDelays(ctx, "src", "dst", []time.Duration{5 * time.Second, 5 * time.Second})
		elapsed := time.Since(start)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if attempts != 1 {
			t.Fatalf("attempts = %d, want 1", attempts)
		}
		if elapsed > 500*time.Millisecond {
			t.Fatalf("cancel took %v, expected immediate abort", elapsed)
		}
	})
}

func TestPublishWindowsRuntimeLockedTimeoutReturnsFriendlyErrorAndRollsBack(t *testing.T) {
	errAccessDenied := errors.New("Access is denied.")

	t.Run("first install timeout hides raw stage path", func(t *testing.T) {
		parent := t.TempDir()
		stage := filepath.Join(parent, runtimeStagePrefix+"999")
		root := filepath.Join(parent, "cuda")
		if err := os.Mkdir(stage, 0o750); err != nil {
			t.Fatal(err)
		}
		attempts := 0
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				attempts++
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errAccessDenied}
			},
			func(err error) bool { return errors.Is(err, errAccessDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		err := publishWindowsRuntime(context.Background(), stage, root)
		if !errors.Is(err, errRuntimePathLocked) {
			t.Fatalf("err = %v, want errRuntimePathLocked", err)
		}
		if attempts != len(renameRetryDelays)+1 {
			t.Fatalf("attempts = %d, want %d", attempts, len(renameRetryDelays)+1)
		}
		msg := err.Error()
		for _, want := range []string{"Windows 安全软件", "占用", "排除项", "Access is denied."} {
			if !strings.Contains(msg, want) {
				t.Fatalf("friendly error %q missing %q", msg, want)
			}
		}
		for _, forbidden := range []string{"rename ", runtimeStagePrefix} {
			if strings.Contains(msg, forbidden) {
				t.Fatalf("friendly error %q leaked raw path token %q", msg, forbidden)
			}
		}
	})

	t.Run("upgrade timeout rolls back previous install safely", func(t *testing.T) {
		parent := t.TempDir()
		root := filepath.Join(parent, "cuda")
		stage := filepath.Join(parent, runtimeStagePrefix+"new")
		for _, dir := range []string{root, stage} {
			if err := os.Mkdir(dir, 0o750); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(root, "sentinel"), []byte("previous"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stage, "sentinel"), []byte("new"), 0o600); err != nil {
			t.Fatal(err)
		}

		rollbackTransient := 0
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				if oldpath == stage && newpath == root {
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errAccessDenied}
				}
				// Also verify rollback itself retries a transient lock once before succeeding.
				if strings.Contains(oldpath, runtimeBackupPrefix) && newpath == root && rollbackTransient == 0 {
					rollbackTransient++
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errAccessDenied}
				}
				return os.Rename(oldpath, newpath)
			},
			func(err error) bool { return errors.Is(err, errAccessDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		err := publishWindowsRuntime(context.Background(), stage, root)
		if !errors.Is(err, errRuntimePathLocked) {
			t.Fatalf("err = %v, want errRuntimePathLocked", err)
		}
		msg := err.Error()
		for _, want := range []string{"旧版深度组件已恢复", "Windows 安全软件", "Access is denied."} {
			if !strings.Contains(msg, want) {
				t.Fatalf("error %q missing %q", msg, want)
			}
		}
		if strings.Contains(msg, "rename ") || strings.Contains(msg, runtimeStagePrefix) {
			t.Fatalf("error %q leaked raw rename path", msg)
		}
		data, readErr := os.ReadFile(filepath.Join(root, "sentinel"))
		if readErr != nil || string(data) != "previous" {
			t.Fatalf("previous install not restored: data=%q err=%v", data, readErr)
		}
		entries, _ := os.ReadDir(parent)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), runtimeBackupPrefix) {
				t.Fatalf("backup dir %q was not cleaned up after rollback", entry.Name())
			}
		}
	})

	t.Run("upgrade cancel still restores previous install", func(t *testing.T) {
		parent := t.TempDir()
		root := filepath.Join(parent, "cuda")
		stage := filepath.Join(parent, runtimeStagePrefix+"cancel")
		for _, dir := range []string{root, stage} {
			if err := os.Mkdir(dir, 0o750); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(root, "sentinel"), []byte("previous"), 0o600); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		withRenameHooks(t,
			func(oldpath, newpath string) error {
				if oldpath == stage && newpath == root {
					cancel()
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errAccessDenied}
				}
				return os.Rename(oldpath, newpath)
			},
			func(err error) bool { return errors.Is(err, errAccessDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		err := publishWindowsRuntime(ctx, stage, root)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		data, readErr := os.ReadFile(filepath.Join(root, "sentinel"))
		if readErr != nil || string(data) != "previous" {
			t.Fatalf("previous install lost on cancel: data=%q err=%v", data, readErr)
		}
	})

	t.Run("upgrade backup locked timeout returns friendly error and keeps root", func(t *testing.T) {
		parent := t.TempDir()
		root := filepath.Join(parent, "cuda")
		stage := filepath.Join(parent, runtimeStagePrefix+"locked-old")
		for _, dir := range []string{root, stage} {
			if err := os.Mkdir(dir, 0o750); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(root, "sentinel"), []byte("previous"), 0o600); err != nil {
			t.Fatal(err)
		}
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errAccessDenied}
			},
			func(err error) bool { return errors.Is(err, errAccessDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		err := publishWindowsRuntime(context.Background(), stage, root)
		if !errors.Is(err, errRuntimePathLocked) {
			t.Fatalf("err = %v, want errRuntimePathLocked", err)
		}
		msg := err.Error()
		for _, want := range []string{"旧版深度组件无法安全替换", "Windows 安全软件", "Access is denied."} {
			if !strings.Contains(msg, want) {
				t.Fatalf("error %q missing %q", msg, want)
			}
		}
		if strings.Contains(msg, "rename ") || strings.Contains(msg, runtimeBackupPrefix) {
			t.Fatalf("error %q leaked raw path", msg)
		}
		data, readErr := os.ReadFile(filepath.Join(root, "sentinel"))
		if readErr != nil || string(data) != "previous" {
			t.Fatalf("previous install disturbed: data=%q err=%v", data, readErr)
		}
		entries, _ := os.ReadDir(parent)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), runtimeBackupPrefix) {
				t.Fatalf("backup dir %q leaked after locked backup rename", entry.Name())
			}
		}
	})
}

func TestPublishWindowsRuntimeRetriesReplaceSuccess(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "cuda")
	stage := filepath.Join(parent, runtimeStagePrefix+"replace")
	for _, dir := range []string{root, stage} {
		if err := os.Mkdir(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "old"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stage, "new"), []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}

	errLocked := errors.New("Access is denied.")
	backupFails := 0
	stageFails := 0
	withRenameHooks(t,
		func(oldpath, newpath string) error {
			if oldpath == root && strings.Contains(newpath, runtimeBackupPrefix) && backupFails < 2 {
				backupFails++
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errLocked}
			}
			if oldpath == stage && newpath == root && stageFails < 3 {
				stageFails++
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errLocked}
			}
			return os.Rename(oldpath, newpath)
		},
		func(err error) bool { return errors.Is(err, errLocked) },
		func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
	)

	if err := publishWindowsRuntime(context.Background(), stage, root); err != nil {
		t.Fatalf("publishWindowsRuntime failed: %v", err)
	}
	if backupFails != 2 || stageFails != 3 {
		t.Fatalf("unexpected retry counts: backup=%d stage=%d", backupFails, stageFails)
	}
	if !pathExists(filepath.Join(root, "new")) || pathExists(filepath.Join(root, "old")) {
		t.Fatal("runtime was not replaced cleanly")
	}
}

func TestPublishVerifiedDownloadRetriesTransientLock(t *testing.T) {
	payload := []byte("verified windows runtime zip payload")
	sum := sha256.Sum256(payload)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(payload)
	}))
	defer server.Close()

	errSharing := errors.New("The process cannot access the file because it is being used by another process.")
	attempts := 0
	withRenameHooks(t,
		func(oldpath, newpath string) error {
			attempts++
			if attempts <= 3 {
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errSharing}
			}
			return os.Rename(oldpath, newpath)
		},
		func(err error) bool { return errors.Is(err, errSharing) },
		func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
	)

	target := filepath.Join(t.TempDir(), "downloads", "depth-runtime-v1-windows-amd64-cuda.zip")
	err := Download(context.Background(), Artifact{
		URLs:   []string{server.URL},
		Size:   int64(len(payload)),
		SHA256: hex.EncodeToString(sum[:]),
	}, target, nil)
	if err != nil {
		t.Fatalf("Download failed: %v", err)
	}
	if attempts != 4 {
		t.Fatalf("rename attempts = %d, want 4", attempts)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != string(payload) {
		t.Fatalf("target content = %q err=%v", got, err)
	}

	t.Run("locked timeout returns friendly error without raw rename path", func(t *testing.T) {
		errDenied := errors.New("Access is denied.")
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errDenied}
			},
			func(err error) bool { return errors.Is(err, errDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)
		lockedTarget := filepath.Join(t.TempDir(), "downloads", "depth-runtime-v1-windows-amd64-cuda.zip")
		err := Download(context.Background(), Artifact{
			URLs:   []string{server.URL},
			Size:   int64(len(payload)),
			SHA256: hex.EncodeToString(sum[:]),
		}, lockedTarget, nil)
		if !errors.Is(err, errRuntimePathLocked) {
			t.Fatalf("err = %v, want errRuntimePathLocked", err)
		}
		msg := err.Error()
		if !strings.Contains(msg, "Windows 安全软件") || !strings.Contains(msg, "Access is denied.") || strings.Contains(msg, "rename ") {
			t.Fatalf("unexpected locked download error: %q", msg)
		}
	})
}

func TestPublishVerifiedDownloadWindowsOverwriteExistingFile(t *testing.T) {
	origWindowsReplace := useWindowsFileReplace
	useWindowsFileReplace = true
	t.Cleanup(func() { useWindowsFileReplace = origWindowsReplace })

	payload := []byte("fresh verified checkpoint bytes")
	sum := sha256.Sum256(payload)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(payload)
	}))
	defer server.Close()
	artifact := Artifact{
		URLs:   []string{server.URL},
		Size:   int64(len(payload)),
		SHA256: hex.EncodeToString(sum[:]),
	}
	errDenied := errors.New("Access is denied.")

	t.Run("transient lock retries and replaces existing file cleanly", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "checkpoints")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(dir, "video_depth_anything_vits.pth")
		if err := os.WriteFile(target, []byte("old-model"), 0o600); err != nil {
			t.Fatal(err)
		}

		backupFails, swapFails := 0, 0
		withRenameHooks(t,
			func(oldpath, newpath string) error {
				if oldpath == target && strings.Contains(newpath, runtimeBackupPrefix) && backupFails < 2 {
					backupFails++
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errDenied}
				}
				if oldpath == target+".download" && newpath == target && swapFails < 2 {
					swapFails++
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errDenied}
				}
				return os.Rename(oldpath, newpath)
			},
			func(err error) bool { return errors.Is(err, errDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		if err := Download(context.Background(), artifact, target, nil); err != nil {
			t.Fatalf("Download overwrite failed: %v", err)
		}
		if backupFails != 2 || swapFails != 2 {
			t.Fatalf("retry counts backup=%d swap=%d, want 2/2", backupFails, swapFails)
		}
		got, err := os.ReadFile(target)
		if err != nil || string(got) != string(payload) {
			t.Fatalf("target = %q err=%v", got, err)
		}
		entries, _ := os.ReadDir(dir)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), runtimeBackupPrefix) {
				t.Fatalf("leaked backup dir %q", entry.Name())
			}
		}
	})

	t.Run("locked timeout rolls back without runtime wording or double prefix", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "checkpoints")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(dir, "video_depth_anything_vits.pth")
		if err := os.WriteFile(target, []byte("old-model"), 0o600); err != nil {
			t.Fatal(err)
		}

		withRenameHooks(t,
			func(oldpath, newpath string) error {
				if oldpath == target+".download" && newpath == target {
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: errDenied}
				}
				return os.Rename(oldpath, newpath)
			},
			func(err error) bool { return errors.Is(err, errDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		err := Download(context.Background(), artifact, target, nil)
		if !errors.Is(err, errRuntimePathLocked) {
			t.Fatalf("err = %v, want errRuntimePathLocked", err)
		}
		msg := err.Error()
		for _, want := range []string{"Windows 安全软件", "占用", "Access is denied."} {
			if !strings.Contains(msg, want) {
				t.Fatalf("error %q missing %q", msg, want)
			}
		}
		for _, forbidden := range []string{"旧版深度组件", "发布深度组件失败", "rename "} {
			if strings.Contains(msg, forbidden) {
				t.Fatalf("file overwrite error %q must not contain %q", msg, forbidden)
			}
		}
		got, readErr := os.ReadFile(target)
		if readErr != nil || string(got) != "old-model" {
			t.Fatalf("original file was not restored: %q err=%v", got, readErr)
		}
	})

	t.Run("non-lock failure rolls back without double prefix or runtime wording", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "downloads")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(dir, "depth-runtime-v1-windows-amd64-cuda.zip")
		if err := os.WriteFile(target, []byte("old-archive"), 0o600); err != nil {
			t.Fatal(err)
		}

		withRenameHooks(t,
			func(oldpath, newpath string) error {
				if oldpath == target+".download" && newpath == target {
					return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: os.ErrInvalid}
				}
				return os.Rename(oldpath, newpath)
			},
			func(err error) bool { return errors.Is(err, errDenied) },
			func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		)

		err := Download(context.Background(), artifact, target, nil)
		if !errors.Is(err, os.ErrInvalid) {
			t.Fatalf("err = %v, want wrapped os.ErrInvalid", err)
		}
		msg := err.Error()
		if strings.Count(msg, "发布深度组件失败") != 1 {
			t.Fatalf("expected single publish prefix, got %q", msg)
		}
		if strings.Contains(msg, "旧版深度组件") {
			t.Fatalf("file overwrite error %q leaked runtime directory wording", msg)
		}
		got, readErr := os.ReadFile(target)
		if readErr != nil || string(got) != "old-archive" {
			t.Fatalf("original file was not restored: %q err=%v", got, readErr)
		}
	})
}

func TestEnsureCleansUpStaleTempDirsAndPreservesValidRuntimes(t *testing.T) {
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	entry, _ := writer.Create(".python/python.exe")
	_, _ = entry.Write([]byte("windows-cuda-python"))
	entry, _ = writer.Create("worker/depth_capture/__init__.py")
	_, _ = entry.Write([]byte("# worker"))
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	model := []byte("model-weights")
	runtimeHash := sha256.Sum256(archive.Bytes())
	modelHash := sha256.Sum256(model)

	var baseURL string
	var envelope []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/manifest.json":
			_, _ = w.Write(envelope)
		case "/runtime.zip":
			_, _ = w.Write(archive.Bytes())
		case "/model":
			_, _ = w.Write(model)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	baseURL = server.URL

	manifest := Manifest{
		Version: 2,
		Runtimes: map[string]Artifact{
			"windows-amd64/cuda": {
				URLs:         []string{baseURL + "/runtime.zip"},
				Size:         int64(archive.Len()),
				SHA256:       hex.EncodeToString(runtimeHash[:]),
				Files:        2,
				ExpandedSize: int64(len("windows-cuda-python") + len("# worker")),
			},
		},
		Model: Artifact{
			URLs:   []string{baseURL + "/model"},
			Size:   int64(len(model)),
			SHA256: hex.EncodeToString(modelHash[:]),
		},
	}
	var public []byte
	envelope, public = signedTestManifest(t, manifest)

	dataDir := t.TempDir()
	winParent := filepath.Join(dataDir, "runtimes", "depth", "v1", "windows-amd64")
	downloadsDir := filepath.Join(dataDir, "downloads")
	checkpointsDir := filepath.Join(dataDir, "models", "video-depth-anything-small", "v1", "checkpoints")
	staleStage1 := filepath.Join(winParent, runtimeStagePrefix+"stale-1")
	staleStage2 := filepath.Join(winParent, runtimeStagePrefix+"stale-2")
	staleBackup := filepath.Join(winParent, runtimeBackupPrefix+"stale-3")
	staleDownloadBackup := filepath.Join(downloadsDir, runtimeBackupPrefix+"stale-dl")
	staleCheckpointBackup := filepath.Join(checkpointsDir, runtimeBackupPrefix+"stale-ckpt")
	validCPU := filepath.Join(winParent, "cpu", ".python")
	validMac := filepath.Join(dataDir, "runtimes", "depth", "v1", "darwin-arm64")
	for _, dir := range []string{
		staleStage1,
		staleStage2,
		filepath.Join(staleBackup, "previous"),
		filepath.Join(staleDownloadBackup, "previous"),
		filepath.Join(staleCheckpointBackup, "previous"),
		validCPU,
		validMac,
	} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(staleStage1, "junk.dll"), []byte("junk"), 0o600)
	_ = os.WriteFile(filepath.Join(staleBackup, "previous", "old.dll"), []byte("old"), 0o600)
	_ = os.WriteFile(filepath.Join(staleDownloadBackup, "previous", "old.zip"), []byte("old-zip"), 0o600)
	_ = os.WriteFile(filepath.Join(staleCheckpointBackup, "previous", "old.pth"), []byte("old-pth"), 0o600)
	_ = os.WriteFile(filepath.Join(downloadsDir, "keep.note"), []byte("keep-dl"), 0o600)
	_ = os.WriteFile(filepath.Join(checkpointsDir, "keep.note"), []byte("keep-ckpt"), 0o600)
	_ = os.WriteFile(filepath.Join(validCPU, "python.exe"), []byte("keep-cpu"), 0o600)
	_ = os.WriteFile(filepath.Join(validMac, "keep"), []byte("keep-mac"), 0o600)

	// Verify symlinks matching the stage prefix are never followed or deleted.
	externalTarget := filepath.Join(t.TempDir(), "external")
	if err := os.MkdirAll(externalTarget, 0o750); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(externalTarget, "important"), []byte("safe"), 0o600)
	if runtime.GOOS != "windows" {
		_ = os.Symlink(externalTarget, filepath.Join(winParent, runtimeStagePrefix+"symlink"))
	}

	installed, err := Ensure(context.Background(), EnsureOptions{
		ManifestURL:      baseURL + "/manifest.json",
		DataDir:          dataDir,
		Platform:         "windows-amd64",
		Variant:          "cuda",
		TrustedPublicKey: public,
	})
	if err != nil {
		t.Fatalf("Ensure failed: %v", err)
	}
	for _, gone := range []string{staleStage1, staleStage2, staleBackup, staleDownloadBackup, staleCheckpointBackup} {
		if pathExists(gone) {
			t.Fatalf("stale dir %s was not cleaned up", gone)
		}
	}
	if data, err := os.ReadFile(filepath.Join(downloadsDir, "keep.note")); err != nil || string(data) != "keep-dl" {
		t.Fatalf("downloads sibling modified: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(checkpointsDir, "keep.note")); err != nil || string(data) != "keep-ckpt" {
		t.Fatalf("checkpoints sibling modified: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(validCPU, "python.exe")); err != nil || string(data) != "keep-cpu" {
		t.Fatalf("valid cpu runtime modified: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(validMac, "keep")); err != nil || string(data) != "keep-mac" {
		t.Fatalf("valid darwin-arm64 runtime modified: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(externalTarget, "important")); err != nil || string(data) != "safe" {
		t.Fatalf("external symlink target modified: %q %v", data, err)
	}
	if !pathExists(installed.Python) {
		t.Fatalf("cuda runtime was not installed at %s", installed.Python)
	}
}

func TestRemoveAllWithRetrySucceedsAfterTransientFailures(t *testing.T) {
	target := filepath.Join(t.TempDir(), runtimeStagePrefix+"defer")
	if err := os.MkdirAll(target, 0o750); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(target, "locked.dll"), []byte("dll"), 0o600)

	errDenied := errors.New("Access is denied.")
	attempts := 0
	var sleeps []time.Duration
	withRemoveHooks(t,
		func(path string) error {
			attempts++
			if attempts <= 2 {
				return &os.PathError{Op: "remove", Path: path, Err: errDenied}
			}
			return os.RemoveAll(path)
		},
		func(err error) bool { return errors.Is(err, errDenied) },
		func(ctx context.Context, delay time.Duration) error {
			sleeps = append(sleeps, delay)
			return nil
		},
	)

	if err := removeAllWithRetry(context.Background(), target); err != nil {
		t.Fatalf("removeAllWithRetry failed: %v", err)
	}
	if attempts != 3 || !reflect.DeepEqual(sleeps, cleanupRetryDelays[:2]) {
		t.Fatalf("attempts=%d sleeps=%v", attempts, sleeps)
	}
	if pathExists(target) {
		t.Fatalf("target %s still exists after retry cleanup", target)
	}
}
