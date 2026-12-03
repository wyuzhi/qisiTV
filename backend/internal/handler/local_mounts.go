package handler

import (
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/localmount"

	"github.com/gin-gonic/gin"
)

const localMountBodyCapJSON = 8 << 10

// RegisterLocalMountRoutes registers read-only local/NAS folder mount management,
// SQLite-backed folder/item browsing, cached thumbnail/poster serving, loopback
// streaming media tickets, and lazy deduplicated materialization into Resources.
func RegisterLocalMountRoutes(r *gin.RouterGroup, owners workspaceOwners, mounts *localmount.Service, resources *asset.Service) {
	unavailable := func(c *gin.Context) bool {
		if mounts != nil {
			return false
		}
		failService(c, kernel.NewAppError(http.StatusServiceUnavailable, "本地目录挂载服务尚未就绪"))
		return true
	}

	r.GET("/local-mounts", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		list, err := mounts.ListMounts(c.Request.Context(), user.ID)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{
			"mounts":                 list,
			"desktopPickerAvailable": mounts.DesktopPickerAvailable(),
			"serverAllowlistEnabled": mounts.ServerAllowlistEnabled(),
		})
	})

	r.POST("/local-mounts", func(c *gin.Context) {
		if !requireTrustedDesktopWritePrincipal(c, "挂载本地目录只能由当前桌面界面发起") {
			return
		}
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, localMountBodyCapJSON)
		var req localmount.CreateMountRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("挂载请求格式无效"))
			return
		}
		created, err := mounts.CreateMount(c.Request.Context(), user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"mount": created})
	})

	r.PATCH("/local-mounts/:id", func(c *gin.Context) {
		if !requireTrustedDesktopWritePrincipal(c, "修改挂载名称只能由当前桌面界面发起") {
			return
		}
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, localMountBodyCapJSON)
		var req struct {
			Name string `json:"name"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("重命名请求格式无效"))
			return
		}
		updated, err := mounts.RenameMount(c.Request.Context(), user.ID, c.Param("id"), req.Name)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"mount": updated})
	})

	r.DELETE("/local-mounts/:id", func(c *gin.Context) {
		if !requireTrustedDesktopWritePrincipal(c, "移除挂载目录只能由当前桌面界面发起") {
			return
		}
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		if err := mounts.DeleteMount(c.Request.Context(), user.ID, c.Param("id")); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"ok": true})
	})

	r.POST("/local-mounts/:id/rescan", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		updated, err := mounts.TriggerRescan(c.Request.Context(), user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"mount": updated})
	})

	r.GET("/local-mounts/:id/folders", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		folders, online, scanning, err := mounts.ListFolders(c.Request.Context(), user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{
			"folders":  folders,
			"online":   online,
			"scanning": scanning,
		})
	})

	r.GET("/local-mounts/:id/items", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		page, err := parsePositiveQueryInt(c.Query("page"), 1)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		pageSize, err := parsePositiveQueryInt(c.Query("pageSize"), 40)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := mounts.ListItems(c.Request.Context(), user.ID, c.Param("id"), localmount.ListItemsRequest{
			Page:     page,
			PageSize: pageSize,
			Folder:   c.Query("folder"),
			Kind:     c.Query("kind"),
			Query:    c.Query("query"),
			Sort:     c.Query("sort"),
		})
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})

	serveMountAsset := func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		mountID := c.Param("id")
		itemID := c.Param("itemId")
		variant := strings.ToLower(strings.TrimSpace(c.Query("variant")))
		if variant == "" {
			variant = "original"
		}
		switch variant {
		case "preview":
			w, _ := strconv.Atoi(strings.TrimSpace(c.Query("w")))
			result, previewErr := mounts.OpenImagePreview(c.Request.Context(), user.ID, mountID, itemID, w)
			if previewErr != nil {
				failService(c, previewErr)
				return
			}
			serveLocalMountPreviewFile(c, result, strings.TrimSpace(c.Query("v")) != "")
			return
		case "poster":
			result, posterErr := mounts.OpenVideoPoster(c.Request.Context(), user.ID, mountID, itemID)
			if posterErr != nil {
				failService(c, posterErr)
				return
			}
			serveLocalMountPreviewFile(c, result, strings.TrimSpace(c.Query("v")) != "")
			return
		case "original":
			opened, openErr := mounts.OpenOriginalReadOnly(user.ID, mountID, itemID)
			if openErr != nil {
				failService(c, openErr)
				return
			}
			defer opened.File.Close()
			serveClampedSeeker(c, opened.MimeType, opened.File, opened.Size, c.GetHeader("Range"))
			return
		default:
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("不支持的素材变体"))
			return
		}
	}

	r.GET("/local-mounts/:id/items/:itemId/asset", serveMountAsset)
	r.HEAD("/local-mounts/:id/items/:itemId/asset", serveMountAsset)

	r.POST("/local-mounts/:id/items/:itemId/media-ticket", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		if resources == nil || resources.MediaTickets() == nil {
			failService(c, asset.ResourceMissing())
			return
		}
		mount, item, err := mounts.GetItem(c.Request.Context(), user.ID, c.Param("id"), c.Param("itemId"))
		if err != nil {
			failService(c, err)
			return
		}
		resolved, err := mounts.ResolveMountFile(mount, item.RelPath)
		if err != nil {
			failService(c, err)
			return
		}
		info, statErr := os.Stat(resolved)
		if statErr != nil || !info.Mode().IsRegular() {
			failService(c, kernel.NotFound("文件不存在"))
			return
		}
		ext := mediaExtensionForResource(item.MimeType, item.Name, item.Kind)
		fileName := item.ItemID + ext
		token, expiresAt, err := resources.MediaTickets().IssueLocalMount(user.ID, mount.ID, item.ItemID, fileName, item.MimeType)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{
			"ticket":    token,
			"path":      "/media/" + token + "/" + fileName,
			"expiresAt": expiresAt.UTC().Format(time.RFC3339),
			"mimeType":  item.MimeType,
			"size":      info.Size(),
			"variant":   "original",
		})
	})

	r.POST("/local-mounts/:id/items/:itemId/materialize", func(c *gin.Context) {
		user, err := currentUser(c, owners)
		if err != nil {
			failService(c, err)
			return
		}
		if unavailable(c) {
			return
		}
		var opts localmount.MaterializeOptions
		if c.Request.Body != nil && c.Request.ContentLength != 0 {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, localMountBodyCapJSON)
			if bindErr := c.ShouldBindJSON(&opts); bindErr != nil && !errors.Is(bindErr, io.EOF) {
				fail(c, http.StatusBadRequest, kernel.BadAuthRequest("入库请求格式无效"))
				return
			}
		}
		result, err := mounts.MaterializeItem(c.Request.Context(), user.ID, c.Param("id"), c.Param("itemId"), opts)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
}

func serveLocalMountPreviewFile(c *gin.Context, result *localmount.PreviewResult, versioned bool) {
	if result == nil || strings.TrimSpace(result.Path) == "" {
		fail(c, http.StatusNotFound, asset.ResourceFileMissing())
		return
	}
	file, err := os.Open(result.Path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			fail(c, http.StatusNotFound, asset.ResourceFileMissing())
			return
		}
		failService(c, err)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		failService(c, err)
		return
	}
	mimeType := strings.TrimSpace(result.MimeType)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	if result.Immutable && versioned {
		c.Header("Cache-Control", "private, max-age=31536000, immutable")
	} else if result.Immutable {
		c.Header("Cache-Control", "private, max-age=60")
	} else {
		c.Header("Cache-Control", "no-store")
	}
	c.Header("Content-Disposition", "inline")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Type", mimeType)
	c.Header("Content-Length", strconv.FormatInt(info.Size(), 10))
	if c.Request.Method == http.MethodHead {
		c.Status(http.StatusOK)
		return
	}
	c.DataFromReader(http.StatusOK, info.Size(), mimeType, file, nil)
}
