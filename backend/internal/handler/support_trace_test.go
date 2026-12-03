package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestSupportHTTPTracePersistsW3CParentAndSkipsPollingAndExport(t *testing.T) {
	h := newRetiredAgentHarness(t)
	defer h.svc.Close()
	r := gin.New()
	r.Use(RequestCorrelationMiddleware(), SupportTracingMiddleware(h.svc))
	r.POST("/api/tasks/:id", func(c *gin.Context) { c.Status(http.StatusConflict) })
	r.GET("/api/tasks/:id", func(c *gin.Context) { c.Status(http.StatusOK) })
	r.POST("/api/diagnostics/export", func(c *gin.Context) { c.Status(http.StatusOK) })
	const traceID = "11223344556677889900aabbccddeeff"
	for _, route := range []struct{ method, path string }{{"POST", "/api/tasks/task-1"}, {"GET", "/api/tasks/task-1"}, {"POST", "/api/diagnostics/export"}} {
		request := httptest.NewRequest(route.method, route.path, nil)
		request.Header.Set("traceparent", "00-"+traceID+"-1122334455667788-01")
		request.Header.Set("X-Canvas-Trace-ID", "legacy-conflicting-trace")
		response := httptest.NewRecorder()
		r.ServeHTTP(response, request)
		if response.Header().Get(traceIDHeader) != traceID {
			t.Fatal("W3C correlation lost")
		}
	}
	owner, err := h.svc.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.SupportTrace().Snapshot(owner.ID, time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if err != nil || len(snapshot.Events) != 2 {
		t.Fatalf("unexpected records: %+v %v", snapshot, err)
	}
	for _, event := range snapshot.Events {
		if event.TraceID != traceID || event.TaskID != "task-1" || event.RequestID == "" {
			t.Fatalf("lost correlation: %+v", event)
		}
		if event.Phase == "start" && event.ParentSpanID != "1122334455667788" {
			t.Fatal("parent lost")
		}
		if event.Phase == "end" && (event.Reason != "http_409" || event.Status != "error") {
			t.Fatal("failure lost")
		}
	}
}

func TestSupportHTTPTraceSkipsFastRoutineCanvasSaveAndRecordsFailures(t *testing.T) {
	prevThreshold := slowRoutineCanvasSaveThreshold
	slowRoutineCanvasSaveThreshold = 2 * time.Millisecond
	t.Cleanup(func() { slowRoutineCanvasSaveThreshold = prevThreshold })

	h := newRetiredAgentHarness(t)
	defer h.svc.Close()
	r := gin.New()
	r.Use(RequestCorrelationMiddleware(), SupportTracingMiddleware(h.svc))
	r.PUT("/api/canvas-projects/:id", func(c *gin.Context) {
		switch c.Param("id") {
		case "conflict-canvas":
			c.Status(http.StatusConflict)
		case "slow-canvas":
			time.Sleep(5 * time.Millisecond)
			c.Status(http.StatusOK)
		default:
			c.Status(http.StatusOK)
		}
	})
	const traceOK = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const traceConflict = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	const traceSlow = "cccccccccccccccccccccccccccccccc"

	okReq := httptest.NewRequest(http.MethodPut, "/api/canvas-projects/ok-canvas", nil)
	okReq.Header.Set("traceparent", "00-"+traceOK+"-1122334455667788-01")
	okRec := httptest.NewRecorder()
	r.ServeHTTP(okRec, okReq)
	if okRec.Header().Get(traceIDHeader) != traceOK {
		t.Fatalf("fast canvas save lost trace header: %q", okRec.Header().Get(traceIDHeader))
	}

	failReq := httptest.NewRequest(http.MethodPut, "/api/canvas-projects/conflict-canvas", nil)
	failReq.Header.Set("traceparent", "00-"+traceConflict+"-1122334455667788-01")
	failRec := httptest.NewRecorder()
	r.ServeHTTP(failRec, failReq)

	slowReq := httptest.NewRequest(http.MethodPut, "/api/canvas-projects/slow-canvas", nil)
	slowReq.Header.Set("traceparent", "00-"+traceSlow+"-1122334455667788-01")
	slowRec := httptest.NewRecorder()
	r.ServeHTTP(slowRec, slowReq)

	owner, err := h.svc.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.SupportTrace().Snapshot(owner.ID, time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Events) != 2 {
		t.Fatalf("expected failed + slow routine canvas saves recorded, got %d events: %+v", len(snapshot.Events), snapshot.Events)
	}
	ev := snapshot.Events[0]
	if ev.Name != "canvas.request" || ev.CanvasID != "conflict-canvas" || ev.TraceID != traceConflict || ev.Reason != "http_409" {
		t.Fatalf("unexpected failed canvas save event: %+v", ev)
	}
	slowEv := snapshot.Events[1]
	if slowEv.Name != "canvas.request" || slowEv.CanvasID != "slow-canvas" || slowEv.TraceID != traceSlow || slowEv.Reason != "slow_canvas_save" {
		t.Fatalf("unexpected slow canvas save event: %+v", slowEv)
	}
}

func TestSupportHTTPTraceRecordsOpsErrorReasonInsteadOfGenericStatus(t *testing.T) {
	h := newRetiredAgentHarness(t)
	defer h.svc.Close()
	r := gin.New()
	r.Use(RequestCorrelationMiddleware(), SupportTracingMiddleware(h.svc))
	r.POST("/api/ops/:op", func(c *gin.Context) {
		setSupportTraceReason(c, "duplicate_node_title")
		c.Status(http.StatusConflict)
	})
	const traceID = "dddddddddddddddddddddddddddddddd"
	req := httptest.NewRequest(http.MethodPost, "/api/ops/canvas.nodes.create", nil)
	req.Header.Set("traceparent", "00-"+traceID+"-1122334455667788-01")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	owner, err := h.svc.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.svc.SupportTrace().Snapshot(owner.ID, time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if err != nil || len(snapshot.Events) != 2 {
		t.Fatalf("unexpected ops trace events: %+v %v", snapshot, err)
	}
	endEv := snapshot.Events[1]
	if endEv.Name != "op.canvas.nodes.create" || endEv.Status != "error" || endEv.Reason != "duplicate_node_title" {
		t.Fatalf("expected op.canvas.nodes.create with duplicate_node_title reason, got %+v", endEv)
	}
}
