package handler

import (
	"net/http"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/storagecleanup"

	"github.com/gin-gonic/gin"
)

const storageCleanupBodyCapJSON = 16 << 10

// RegisterStorageCleanupRoutes exposes read-only dry-run storage inspection
// and categorized local cleanup endpoints backed by internal/storagecleanup.
func RegisterStorageCleanupRoutes(r *gin.RouterGroup, owners workspaceOwners, cleanupSvc *storagecleanup.Service) {
	unavailable := func(c *gin.Context) bool {
		if cleanupSvc != nil {
			return false
		}
		failService(c, kernel.NewAppError(http.StatusServiceUnavailable, "存储清理服务尚未就绪"))
		return true
	}

	r.GET("/storage/cleanup-preview", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		preview, err := cleanupSvc.Preview(c.Request.Context(), user.ID)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, preview)
	})

	r.POST("/storage/cleanup", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, storageCleanupBodyCapJSON)
		var req struct {
			Categories []string `json:"categories"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("存储清理参数格式无效"))
			return
		}
		result, err := cleanupSvc.Cleanup(c.Request.Context(), user.ID, req.Categories)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, result)
	})
}
