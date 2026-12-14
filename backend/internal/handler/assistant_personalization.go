package handler

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"qisitv/backend/internal/assistantpersonalization"
	"qisitv/backend/internal/kernel"
)

// RegisterAssistantPersonalizationRoutes exposes BeefTV-scoped AGENTS.md and
// prompts/*.md management under the same loopback + trusted-UI/client guard as
// /assistant/settings.
func RegisterAssistantPersonalizationRoutes(r gin.IRouter, svc ownerCredentialDirs, guard func(*gin.Context, bool) bool) {
	var personalizationSvc *assistantpersonalization.Service
	if !isNilService(svc) {
		personalizationSvc = assistantpersonalization.NewService(svc.DataDir())
	}
	resolveService := func(c *gin.Context) *assistantpersonalization.Service {
		if personalizationSvc == nil {
			fail(c, http.StatusServiceUnavailable, kernel.BadAuthRequest("工作区数据目录未就绪"))
			return nil
		}
		return personalizationSvc
	}
	handleErr := func(c *gin.Context, err error) {
		switch {
		case errors.Is(err, assistantpersonalization.ErrValidation):
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest(err.Error()))
		case errors.Is(err, assistantpersonalization.ErrNotFound):
			fail(c, http.StatusNotFound, kernel.BadAuthRequest("未找到指定的快捷指令"))
		case errors.Is(err, assistantpersonalization.ErrConflict):
			fail(c, http.StatusConflict, kernel.BadAuthRequest(err.Error()))
		default:
			failService(c, err)
		}
	}
	handleBindErr := func(c *gin.Context, err error, fallbackMsg string) {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			c.JSON(http.StatusRequestEntityTooLarge, gin.H{"code": http.StatusRequestEntityTooLarge, "reason": "body_too_large", "msg": "请求体超过上限"})
			return
		}
		fail(c, http.StatusBadRequest, kernel.BadAuthRequest(fallbackMsg))
	}

	r.GET("/assistant/personalization", func(c *gin.Context) {
		if !guard(c, false) {
			return
		}
		p := resolveService(c)
		if p == nil {
			return
		}
		snap, err := p.Get()
		if err != nil {
			handleErr(c, err)
			return
		}
		ok(c, snap)
	})

	r.PUT("/assistant/personalization/instructions", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		p := resolveService(c)
		if p == nil {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
		var req struct {
			Instructions *string `json:"instructions"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			handleBindErr(c, err, "请填写有效的个性化说明")
			return
		}
		if req.Instructions == nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("请填写有效的个性化说明"))
			return
		}
		snap, err := p.SaveInstructions(*req.Instructions)
		if err != nil {
			handleErr(c, err)
			return
		}
		ok(c, snap)
	})

	r.PUT("/assistant/personalization/prompts/:name", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		p := resolveService(c)
		if p == nil {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 128<<10)
		var req struct {
			Description string `json:"description"`
			Content     string `json:"content"`
			Overwrite   *bool  `json:"overwrite"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			handleBindErr(c, err, "请填写有效的快捷指令内容")
			return
		}
		overwrite := true
		if req.Overwrite != nil {
			overwrite = *req.Overwrite
		}
		snap, err := p.SavePrompt(c.Param("name"), req.Description, req.Content, overwrite)
		if err != nil {
			handleErr(c, err)
			return
		}
		ok(c, snap)
	})

	r.DELETE("/assistant/personalization/prompts/:name", func(c *gin.Context) {
		if !guard(c, true) {
			return
		}
		p := resolveService(c)
		if p == nil {
			return
		}
		snap, err := p.DeletePrompt(c.Param("name"))
		if err != nil {
			handleErr(c, err)
			return
		}
		ok(c, snap)
	})
}
