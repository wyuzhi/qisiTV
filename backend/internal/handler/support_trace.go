package handler

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/supporttrace"

	"github.com/gin-gonic/gin"
)

const supportTraceReasonKey = "canvas.support_trace_reason"

var slowRoutineCanvasSaveThreshold = time.Second

func setSupportTraceReason(c *gin.Context, reason string) {
	if c == nil {
		return
	}
	if reason = strings.TrimSpace(reason); reason != "" {
		c.Set(supportTraceReasonKey, reason)
	}
}

// supportTraces starts a support span. A nil recorder skips tracing, matching
// the previous nil-service short circuit.
type supportTraces interface {
	workspaceOwners
	SupportTrace() *supporttrace.Recorder
}

// SupportTracingMiddleware records business mutations, not successful polling.
// It reads neither request nor response bodies and does not alter auth/errors.
func SupportTracingMiddleware(traces supportTraces) gin.HandlerFunc {
	return func(c *gin.Context) {
		if traces == nil || c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead || c.Request.Method == http.MethodOptions || strings.Contains(c.FullPath(), "/diagnostics/") {
			c.Next()
			return
		}
		user, err := currentUser(c, traces)
		if err != nil || user == nil {
			c.Next()
			return
		}
		fields := supporttrace.Fields{UserID: user.ID, RequestID: RequestID(c)}
		name := "http.request"
		switch {
		case strings.HasPrefix(c.FullPath(), "/api/tasks"):
			fields.TaskID = c.Param("id")
			name = "generation.request"
		case strings.HasPrefix(c.FullPath(), "/api/canvas-projects"):
			fields.CanvasID = c.Param("id")
			name = "canvas.request"
		case strings.HasPrefix(c.FullPath(), "/api/assistant"):
			fields.TurnID = c.Param("turnId")
			name = "assistant.request"
		case strings.HasPrefix(c.FullPath(), "/api/ops/"):
			if op := strings.TrimSpace(c.Param("op")); op != "" && isSafeOpTraceName(op) {
				name = "op." + op
			} else {
				name = "op.execute"
			}
		}
		// Routine fast 200 canvas autosaves (PUT /api/canvas-projects/:id) fire on
		// every canvas edit and previously flooded backend/events.jsonl with 2 lines
		// + 1 fsync per save. Only record them when they fail or exceed 1s; trace ID
		// headers remain handled by RequestCorrelationMiddleware.
		if c.Request.Method == http.MethodPut && c.FullPath() == "/api/canvas-projects/:id" {
			started := time.Now()
			c.Next()
			status := c.Writer.Status()
			if status >= 400 || time.Since(started) >= slowRoutineCanvasSaveThreshold {
				if status >= 400 {
					fields.Reason = "http_" + strconv.Itoa(status)
				} else {
					fields.Reason = "slow_canvas_save"
				}
				traces.SupportTrace().Event(c.Request.Context(), name, fields)
			}
			return
		}
		ctx, finish := traces.SupportTrace().Start(c.Request.Context(), name, fields)
		c.Request = c.Request.WithContext(ctx)
		if traceID := supporttrace.TraceID(ctx); traceID != "" {
			c.Set(traceIDKey, traceID)
			c.Header(traceIDHeader, traceID)
		}
		defer func() {
			reason := ""
			if c.Writer.Status() >= 400 {
				if custom := strings.TrimSpace(c.GetString(supportTraceReasonKey)); custom != "" {
					reason = custom
				} else {
					reason = "http_" + strconv.Itoa(c.Writer.Status())
				}
			}
			finish(reason)
		}()
		c.Next()
	}
}

func isSafeOpTraceName(op string) bool {
	if len(op) == 0 || len(op) > 64 {
		return false
	}
	for _, r := range op {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '.' {
			continue
		}
		return false
	}
	return op[0] >= 'a' && op[0] <= 'z'
}
