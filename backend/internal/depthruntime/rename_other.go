//go:build !windows

package depthruntime

func isTransientRenameError(error) bool {
	return false
}

func isTransientRemoveError(error) bool {
	return false
}
