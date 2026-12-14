//go:build windows

package depthruntime

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

func isTransientRenameError(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_USER_MAPPED_FILE) ||
		errors.Is(err, os.ErrPermission)
}

func isTransientRemoveError(err error) bool {
	return isTransientRenameError(err) || errors.Is(err, windows.ERROR_DIR_NOT_EMPTY)
}
