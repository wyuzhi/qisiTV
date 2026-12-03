package localmount

import (
	"net/http"

	"infinite-canvas/backend/internal/kernel"
)

const (
	ReasonMountOffline       kernel.ErrorReason = "mount_offline"
	ReasonFileNotFound       kernel.ErrorReason = "file_not_found"
	ReasonMountNotFound      kernel.ErrorReason = "mount_not_found"
	ReasonMountDuplicate     kernel.ErrorReason = "mount_duplicate"
	ReasonInvalidMountRoot   kernel.ErrorReason = "invalid_mount_root"
	ReasonInvalidPath        kernel.ErrorReason = "invalid_path"
	ReasonLocalMountDisabled kernel.ErrorReason = "local_mount_disabled"
	ReasonInvalidDirToken    kernel.ErrorReason = "invalid_dir_token"
	ReasonPreviewUnavailable kernel.ErrorReason = "preview_unavailable"
)

func errMountOffline() *kernel.AppError {
	return &kernel.AppError{
		Status:    http.StatusServiceUnavailable,
		Code:      http.StatusServiceUnavailable,
		Reason:    ReasonMountOffline,
		Message:   "挂载目录当前离线或无法访问，请检查磁盘或 NAS 连接",
		Retryable: true,
	}
}

func errFileNotFound() *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusNotFound,
		Code:    http.StatusNotFound,
		Reason:  ReasonFileNotFound,
		Message: "文件不存在或已从源目录移除",
	}
}

func errMountNotFound() *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusNotFound,
		Code:    http.StatusNotFound,
		Reason:  ReasonMountNotFound,
		Message: "挂载目录不存在",
	}
}

func errMountDuplicate() *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusConflict,
		Code:    http.StatusConflict,
		Reason:  ReasonMountDuplicate,
		Message: "该目录已经挂载过了",
	}
}

func errInvalidMountRoot(msg string) *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusBadRequest,
		Code:    http.StatusBadRequest,
		Reason:  ReasonInvalidMountRoot,
		Message: msg,
	}
}

func errInvalidRelPath() *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusBadRequest,
		Code:    http.StatusBadRequest,
		Reason:  ReasonInvalidPath,
		Message: "无效的相对文件路径",
	}
}

func errLocalMountDisabled(msg string) *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusForbidden,
		Code:    http.StatusForbidden,
		Reason:  ReasonLocalMountDisabled,
		Message: msg,
	}
}

func errInvalidDirToken() *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusBadRequest,
		Code:    http.StatusBadRequest,
		Reason:  ReasonInvalidDirToken,
		Message: "目录选择授权已失效，请重新选择目录",
	}
}

func errPreviewUnavailable(msg string) *kernel.AppError {
	return &kernel.AppError{
		Status:  http.StatusUnprocessableEntity,
		Code:    http.StatusUnprocessableEntity,
		Reason:  ReasonPreviewUnavailable,
		Message: msg,
	}
}
