package handler

import (
	"context"
	"github.com/gin-gonic/gin"
	"net/http"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/topaz"
	"time"
)

type mediaUpscaleService interface {
	workspaceOwners
	runtimePolicies
	RecoverMediaUpscale(ctx context.Context, user, id string) (*model.Task, error)
	MediaUpscaleCapabilities(ctx context.Context) map[string]any
	EstimateMediaUpscale(ctx context.Context, user string, request topaz.Request) (map[string]any, error)
	CreateMediaUpscale(ctx context.Context, user string, request topaz.Request) (*model.Task, error)
}

func registerMediaUpscaleRoutes(r *gin.RouterGroup, svc mediaUpscaleService) {
	r.POST("/media-upscale/tasks/:id/recover", func(c *gin.Context) {
		if !requireTrustedDesktopWritePrincipal(c, "原任务恢复只能由当前桌面界面发起") {
			return
		}
		user, e := currentUser(c, svc)
		if e != nil {
			failService(c, e)
			return
		}
		task, e := svc.RecoverMediaUpscale(c.Request.Context(), user.ID, c.Param("id"))
		if e != nil {
			failService(c, e)
			return
		}
		ok(c, task)
	})
	r.GET("/media-upscale/capabilities", func(c *gin.Context) {
		user, e := currentUser(c, svc)
		if e != nil {
			failService(c, e)
			return
		}
		ctx := generation.WithCallMeta(c.Request.Context(), generation.CallMeta{UserID: user.ID})
		ok(c, svc.MediaUpscaleCapabilities(ctx))
	})
	for _, path := range []string{"estimate", "tasks"} {
		action := path
		r.POST("/media-upscale/"+action, func(c *gin.Context) {
			if !requireTrustedDesktopWritePrincipal(c, "超分只能由当前桌面界面发起") {
				return
			}
			user, e := currentUser(c, svc)
			if e != nil {
				failService(c, e)
				return
			}
			policy, available := loadRuntimePolicy(c, svc)
			if !available || !enforcePolicyRateLimit(c, policy, "media-upscale:"+action+":"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
				return
			}
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
			var req topaz.Request
			if e = c.ShouldBindJSON(&req); e != nil {
				fail(c, 400, e)
				return
			}
			if action == "estimate" {
				value, e := svc.EstimateMediaUpscale(c.Request.Context(), user.ID, req)
				if e != nil {
					failService(c, e)
					return
				}
				ok(c, value)
				return
			}
			task, e := svc.CreateMediaUpscale(c.Request.Context(), user.ID, req)
			if e != nil {
				failService(c, e)
				return
			}
			ok(c, task)
		})
	}
}
