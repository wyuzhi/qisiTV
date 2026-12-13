package handler

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"infinite-canvas/backend/internal/cloudsync"
	"infinite-canvas/backend/internal/kernel"

	"github.com/gin-gonic/gin"
)

const cloudSyncBodyCapJSON = 16 << 10

// RegisterCloudSyncRoutes exposes local desktop cloud-sync endpoints backed by
// the cloudsync domain package (never touching internal/app).
func RegisterCloudSyncRoutes(r *gin.RouterGroup, owners workspaceOwners, syncSvc *cloudsync.Service) {
	unavailable := func(c *gin.Context) bool {
		if syncSvc != nil {
			return false
		}
		failService(c, kernel.NewAppError(http.StatusServiceUnavailable, "云同步服务尚未就绪"))
		return true
	}

	failCloudSync := func(c *gin.Context, err error) {
		var conflictErr *cloudsync.ConflictError
		if errors.As(err, &conflictErr) {
			writeFailure(c, http.StatusConflict, http.StatusConflict, kernel.ErrorReason(cloudsync.ReasonRevisionConflict), conflictErr.Error(), map[string]any{
				"conflict": conflictErr.Info,
			})
			return
		}
		failService(c, err)
	}

	r.GET("/cloud-sync/status", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		status, err := syncSvc.Status(c.Request.Context(), user.ID)
		if err != nil {
			failCloudSync(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, status)
	})

	// Live blob transfer progress for the upload/download currently running.
	r.GET("/cloud-sync/progress", func(c *gin.Context) {
		if _, err := currentUser(c, owners); err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, syncSvc.Progress())
	})

	r.GET("/cloud-sync/canvases", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		items, err := syncSvc.ListCanvases(c.Request.Context(), user.ID)
		if err != nil {
			failCloudSync(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, gin.H{"items": items})
	})

	r.POST("/cloud-sync/canvases/:id/push", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		var req struct {
			AutoResolve *bool  `json:"autoResolve"`
			Summary     string `json:"summary"`
		}
		if c.Request.Body != nil && c.Request.ContentLength != 0 {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, cloudSyncBodyCapJSON)
			if bindErr := c.ShouldBindJSON(&req); bindErr != nil && !errors.Is(bindErr, io.EOF) {
				fail(c, http.StatusBadRequest, kernel.BadAuthRequest("云同步推送参数格式无效"))
				return
			}
		}
		autoResolve := true
		if req.AutoResolve != nil {
			autoResolve = *req.AutoResolve
		}
		result, err := syncSvc.PushCanvas(c.Request.Context(), user.ID, c.Param("id"), cloudsync.PushOptions{
			AutoResolve: autoResolve,
			Summary:     req.Summary,
		})
		if err != nil {
			failCloudSync(c, err)
			return
		}
		ok(c, result)
	})

	r.POST("/cloud-sync/canvases/:id/pull", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		var req struct {
			ForceOverwrite bool `json:"forceOverwrite"`
		}
		if c.Request.Body != nil && c.Request.ContentLength != 0 {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, cloudSyncBodyCapJSON)
			if bindErr := c.ShouldBindJSON(&req); bindErr != nil && !errors.Is(bindErr, io.EOF) {
				fail(c, http.StatusBadRequest, kernel.BadAuthRequest("云同步拉取参数格式无效"))
				return
			}
		}
		result, err := syncSvc.PullCanvas(c.Request.Context(), user.ID, c.Param("id"), cloudsync.PullOptions{
			ForceOverwrite: req.ForceOverwrite,
		})
		if err != nil {
			failCloudSync(c, err)
			return
		}
		ok(c, result)
	})

	r.DELETE("/cloud-sync/canvases/:id", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		canvasID := strings.TrimSpace(c.Param("id"))
		if err := syncSvc.DeleteCloudCanvas(c.Request.Context(), user.ID, canvasID); err != nil {
			failCloudSync(c, err)
			return
		}
		ok(c, gin.H{"ok": true, "canvasId": canvasID})
	})

	r.GET("/cloud-sync/canvases/:id/revisions", func(c *gin.Context) {
		if _, err := currentUser(c, owners); err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		limit := 20
		if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
			parsed, parseErr := strconv.Atoi(raw)
			if parseErr != nil || parsed <= 0 || parsed > 100 {
				fail(c, http.StatusBadRequest, kernel.BadAuthRequest("版本列表 limit 参数无效"))
				return
			}
			limit = parsed
		}
		items, err := syncSvc.ListRevisions(c.Request.Context(), c.Param("id"), limit)
		if err != nil {
			failCloudSync(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, gin.H{"items": items})
	})

	r.POST("/cloud-sync/canvases/:id/revisions/:rev/restore", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		rev, parseErr := strconv.ParseInt(strings.TrimSpace(c.Param("rev")), 10, 64)
		if parseErr != nil || rev <= 0 {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("目标云端版本号无效"))
			return
		}
		result, err := syncSvc.RestoreRevision(c.Request.Context(), user.ID, c.Param("id"), rev)
		if err != nil {
			failCloudSync(c, err)
			return
		}
		ok(c, result)
	})

	r.POST("/cloud-sync/trash/purge", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		result, err := syncSvc.PurgeTrash(c.Request.Context(), user.ID)
		if err != nil {
			failCloudSync(c, err)
			return
		}
		ok(c, result)
	})
}
