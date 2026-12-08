package beeftv

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func strPtr(v string) *string { return &v }
func int64Ptr(v int64) *int64 { return &v }

func TestIsRetryableUnbilledBusyError(t *testing.T) {
	cases := []struct {
		name string
		task MediaTask
		want bool
	}{
		{
			name: "refunded zero-charge queue_full is safely retryable",
			task: MediaTask{
				TaskID:       "task_busy_1",
				BillingState: strPtr("refunded"),
				UsageState:   strPtr("failed"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "当前视频生成通道繁忙，本次未扣费"},
			},
			want: true,
		},
		{
			name: "refunded zero-charge rate_limit category without reason is safely retryable",
			task: MediaTask{
				TaskID:       "task_rl_1",
				BillingState: strPtr("refunded"),
				UsageState:   strPtr("failed"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "rate_limit", Message: "请求过于频繁"},
			},
			want: true,
		},
		{
			name: "unbilled billing_state fails closed",
			task: MediaTask{
				TaskID:       "task_unbilled_1",
				BillingState: strPtr("unbilled"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "rate_limit", Reason: "queue_full", Message: "请求过于频繁"},
			},
			want: false,
		},
		{
			name: "missing charged_quota fails closed even when refunded",
			task: MediaTask{
				TaskID:       "task_nil_quota",
				BillingState: strPtr("refunded"),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "通道繁忙"},
			},
			want: false,
		},
		{
			name: "negative charged_quota fails closed",
			task: MediaTask{
				TaskID:       "task_neg_quota",
				BillingState: strPtr("refunded"),
				ChargedQuota: int64Ptr(-1),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "通道繁忙"},
			},
			want: false,
		},
		{
			name: "completed or pending usage_state fails closed",
			task: MediaTask{
				TaskID:       "task_pending_usage",
				BillingState: strPtr("refunded"),
				UsageState:   strPtr("pending"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "通道繁忙"},
			},
			want: false,
		},
		{
			name: "rate_limit category with non-transient reason fails closed",
			task: MediaTask{
				TaskID:       "task_account_quota",
				BillingState: strPtr("refunded"),
				UsageState:   strPtr("failed"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "rate_limit", Reason: "account_quota_exhausted", Message: "余额不足"},
			},
			want: false,
		},
		{
			name: "settled queue_full must NOT retry to avoid double charge",
			task: MediaTask{
				TaskID:       "task_paid_1",
				BillingState: strPtr("settled"),
				ChargedQuota: int64Ptr(800),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "通道繁忙"},
			},
			want: false,
		},
		{
			name: "missing billing_state fails closed",
			task: MediaTask{
				TaskID:       "task_unknown_bill",
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "通道繁忙"},
			},
			want: false,
		},
		{
			name: "positive charged_quota fails closed even if refunded tag",
			task: MediaTask{
				TaskID:       "task_nonzero_charge",
				BillingState: strPtr("refunded"),
				ChargedQuota: int64Ptr(50),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", Message: "通道繁忙"},
			},
			want: false,
		},
		{
			name: "refunded moderation failure must NOT retry",
			task: MediaTask{
				TaskID:       "task_mod_1",
				BillingState: strPtr("refunded"),
				UsageState:   strPtr("failed"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_generation_failed", Category: "input", Reason: "moderation_blocked", Message: "触发审核"},
			},
			want: false,
		},
		{
			name: "pending unknown result must NOT start new attempt",
			task: MediaTask{
				TaskID:       "task_pending_1",
				BillingState: strPtr("refunded"),
				ChargedQuota: int64Ptr(0),
				Error:        &MediaTaskError{Code: "media_result_unknown", Category: "rate_limit", Reason: "queue_full", Message: "结果待确认"},
			},
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.task.failure()
			if got := IsRetryableUnbilledBusyError(err); got != tc.want {
				t.Fatalf("IsRetryableUnbilledBusyError(%#v) = %v, want %v", err, got, tc.want)
			}
			wrapped := fmt.Errorf("wrapped: %w", err)
			if got := IsRetryableUnbilledBusyError(wrapped); got != tc.want {
				t.Fatalf("wrapped IsRetryableUnbilledBusyError = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestMediaClientExecuteDecodesQueueFullFixtureAsRetryableUnbilledBusy(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	rawFixture, err := os.ReadFile(filepath.Join("testdata", "managed-media", "video-failed-queue-full.json"))
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set(MediaProtocolHeader, MediaProtocolVersion)
			_, _ = w.Write([]byte(`{"media_protocol":{"version":"` + MediaProtocolVersion + `","supported_media_types":["video"],"task_submit_url":"/v1/media/tasks","task_query_url_template":"/v1/media/tasks/{task_ref}","uploads_url":"/v1/media/uploads"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(rawFixture)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	client := &MediaClient{
		BaseURL:       server.URL,
		APIKey:        "fixture",
		AllowHTTPTest: true,
		State:         &mediaMemoryFence{},
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, execErr := client.Execute(ctx, MediaRequest{
		TaskRef:   "busy-attempt",
		MediaType: "video",
		Model:     "video-fixture",
		Operation: "text_to_video",
	}, nil)
	if !IsRetryableUnbilledBusyError(execErr) {
		t.Fatalf("expected queue_full fixture error to be retryable unbilled busy, got %#v", execErr)
	}
}
