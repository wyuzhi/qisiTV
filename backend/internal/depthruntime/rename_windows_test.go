//go:build windows

package depthruntime

import (
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsTransientRenameErrorClassification(t *testing.T) {
	retryable := []error{
		windows.ERROR_ACCESS_DENIED,
		windows.ERROR_SHARING_VIOLATION,
		windows.ERROR_LOCK_VIOLATION,
		windows.ERROR_USER_MAPPED_FILE,
		os.ErrPermission,
		&os.LinkError{Op: "rename", Old: `C:\tmp\stage`, New: `C:\tmp\cuda`, Err: windows.ERROR_ACCESS_DENIED},
		&os.LinkError{Op: "rename", Old: `C:\tmp\stage`, New: `C:\tmp\cuda`, Err: windows.ERROR_SHARING_VIOLATION},
		&os.LinkError{Op: "rename", Old: `C:\tmp\stage`, New: `C:\tmp\cuda`, Err: windows.ERROR_LOCK_VIOLATION},
	}
	for _, err := range retryable {
		if !isTransientRenameError(err) {
			t.Errorf("isTransientRenameError(%v) = false, want true", err)
		}
		if !isTransientRemoveError(err) {
			t.Errorf("isTransientRemoveError(%v) = false, want true", err)
		}
	}

	nonRetryableRename := []error{
		nil,
		os.ErrNotExist,
		windows.ERROR_FILE_NOT_FOUND,
		windows.ERROR_PATH_NOT_FOUND,
		windows.ERROR_NOT_SAME_DEVICE,
		windows.ERROR_DIR_NOT_EMPTY,
	}
	for _, err := range nonRetryableRename {
		if isTransientRenameError(err) {
			t.Errorf("isTransientRenameError(%v) = true, want false", err)
		}
	}

	if !isTransientRemoveError(windows.ERROR_DIR_NOT_EMPTY) {
		t.Errorf("isTransientRemoveError(ERROR_DIR_NOT_EMPTY) = false, want true")
	}
	if isTransientRemoveError(os.ErrNotExist) {
		t.Errorf("isTransientRemoveError(os.ErrNotExist) = true, want false")
	}
}
