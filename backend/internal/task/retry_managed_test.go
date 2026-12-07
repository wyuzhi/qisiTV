package task

import (
	"crypto/x509"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/taskruntime"
)

type refreshingSecrets struct {
	baseURL      string
	apiKey       string
	resolveErr   error
	resolveCalls int
	protectCalls int
}

func (r *refreshingSecrets) ResolveManaged(input map[string]any) (map[string]any, error) {
	r.resolveCalls++
	if r.resolveErr != nil {
		return nil, r.resolveErr
	}
	config, _ := input["config"].(map[string]any)
	if config == nil {
		return input, nil
	}
	next := map[string]any{}
	for k, v := range config {
		next[k] = v
	}
	if r.baseURL != "" {
		next["baseUrl"] = r.baseURL
	}
	if r.apiKey != "" {
		next["apiKey"] = r.apiKey
	}
	input["config"] = next
	return input, nil
}

func (r *refreshingSecrets) Protect(input map[string]any) error {
	r.protectCalls++
	config, _ := input["config"].(map[string]any)
	if config != nil {
		if raw, ok := config["apiKey"].(string); ok && raw != "" && !strings.HasPrefix(raw, "enc:") {
			config["apiKey"] = "enc:" + raw
		}
	}
	return nil
}

func (r *refreshingSecrets) DecryptInputJSON(raw string) (string, error) {
	return strings.ReplaceAll(raw, `"enc:`, `"`), nil
}

func TestRetryRefreshesManagedBeefTVCredentialsForUnsubmittedTask(t *testing.T) {
	t.Run("managed unsubmitted task picks up fresh baseUrl and apiKey", func(t *testing.T) {
		store := newMemStore()
		secrets := &refreshingSecrets{baseURL: beeftv.ProductionOrigin, apiKey: "fresh-key"}
		svc := domainService(store, func(d *Dependencies) { d.Secrets = secrets })
		store.tasks["t-managed"] = model.Task{
			ID: "t-managed", UserID: "user", Type: "canvas_video", Status: model.TaskStatusFailed,
			Stage: "任务失败", Error: "未能连接服务，本次请求尚未提交。请检查网络或代理后重试。", ErrorCode: "request_not_sent",
			InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","baseUrl":"https://beeftv.app","apiKey":"enc:old-key","model":"seedance-2.0-fast"}}`,
		}
		retried, err := svc.Retry("user", "t-managed")
		if err != nil {
			t.Fatalf("retry managed task: %v", err)
		}
		if secrets.resolveCalls != 1 || secrets.protectCalls != 1 {
			t.Fatalf("resolve=%d protect=%d", secrets.resolveCalls, secrets.protectCalls)
		}
		var saved map[string]any
		if err := json.Unmarshal([]byte(retried.InputJSON), &saved); err != nil {
			t.Fatal(err)
		}
		cfg, _ := saved["config"].(map[string]any)
		if cfg["baseUrl"] != beeftv.ProductionOrigin || cfg["apiKey"] != "enc:fresh-key" {
			t.Fatalf("config not refreshed and protected: %#v", cfg)
		}
	})

	t.Run("custom channel task skips managed credential refresh", func(t *testing.T) {
		store := newMemStore()
		secrets := &refreshingSecrets{baseURL: beeftv.ProductionOrigin, apiKey: "fresh-key"}
		svc := domainService(store, func(d *Dependencies) { d.Secrets = secrets })
		original := `{"mode":"video","config":{"channelId":"custom","baseUrl":"https://studio.example","apiKey":"enc:custom-key","model":"seedance-2.0-fast"}}`
		store.tasks["t-custom"] = model.Task{
			ID: "t-custom", UserID: "user", Type: "canvas_video", Status: model.TaskStatusFailed,
			Stage: "任务失败", Error: "未能连接服务，本次请求尚未提交。请检查网络或代理后重试。", ErrorCode: "request_not_sent",
			InputJSON: original,
		}
		retried, err := svc.Retry("user", "t-custom")
		if err != nil {
			t.Fatalf("retry custom task: %v", err)
		}
		if secrets.resolveCalls != 0 || secrets.protectCalls != 0 || retried.InputJSON != original {
			t.Fatalf("custom task mutated: resolve=%d protect=%d input=%s", secrets.resolveCalls, secrets.protectCalls, retried.InputJSON)
		}
	})

	t.Run("managed credential resolution failure aborts retry", func(t *testing.T) {
		store := newMemStore()
		secrets := &refreshingSecrets{resolveErr: errors.New("BeefTV 连接已失效，请重新连接")}
		svc := domainService(store, func(d *Dependencies) { d.Secrets = secrets })
		store.tasks["t-revoked"] = model.Task{
			ID: "t-revoked", UserID: "user", Type: "canvas_video", Status: model.TaskStatusFailed,
			Stage: "任务失败", Error: "未能连接服务，本次请求尚未提交。请检查网络或代理后重试。", ErrorCode: "request_not_sent",
			InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","baseUrl":"https://beeftv.app","apiKey":"enc:old-key","model":"seedance-2.0-fast"}}`,
		}
		if _, err := svc.Retry("user", "t-revoked"); err == nil || !strings.Contains(err.Error(), "重新连接") {
			t.Fatalf("expected credential error, got %v", err)
		}
	})

	t.Run("disconnected managed connection cannot resurrect old key", func(t *testing.T) {
		store := newMemStore()
		secrets := &refreshingSecrets{}
		svc := domainService(store, func(d *Dependencies) { d.Secrets = secrets })
		store.tasks["t-disconnected"] = model.Task{
			ID: "t-disconnected", UserID: "user", Type: "canvas_video", Status: model.TaskStatusFailed,
			Stage: "任务失败", Error: "未能连接服务，本次请求尚未提交。请检查网络或代理后重试。", ErrorCode: "request_not_sent",
			InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","baseUrl":"https://beeftv.app","apiKey":"enc:old-key","model":"seedance-2.0-fast"}}`,
		}
		if _, err := svc.Retry("user", "t-disconnected"); err == nil || !strings.Contains(err.Error(), "重新连接") {
			t.Fatalf("expected disconnected managed retry to fail, got %v", err)
		}
	})

	t.Run("recovery no_result unlocked submission_unknown refreshes managed credentials", func(t *testing.T) {
		store := newMemStore()
		secrets := &refreshingSecrets{baseURL: beeftv.ProductionOrigin, apiKey: "fresh-key"}
		svc := domainService(store, func(d *Dependencies) { d.Secrets = secrets })
		noResult := RecoveryNoResult
		store.tasks["t-recovered-no-result"] = model.Task{
			ID: "t-recovered-no-result", UserID: "user", Type: "canvas_video", Status: model.TaskStatusFailed,
			Stage: "submission_unknown", RecoveryOutcome: &noResult,
			Error: "请求过于频繁。请稍后再试。", ErrorCode: "submission_uncertain",
			InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","baseUrl":"https://beeftv.app","apiKey":"enc:old-key","model":"seedance-2.0-fast"}}`,
		}
		retried, err := svc.Retry("user", "t-recovered-no-result")
		if err != nil {
			t.Fatalf("retry recovered no_result task: %v", err)
		}
		var saved map[string]any
		if err := json.Unmarshal([]byte(retried.InputJSON), &saved); err != nil {
			t.Fatal(err)
		}
		cfg, _ := saved["config"].(map[string]any)
		if cfg["baseUrl"] != beeftv.ProductionOrigin || cfg["apiKey"] != "enc:fresh-key" {
			t.Fatalf("unlocked task did not refresh managed credentials: %#v", cfg)
		}
	})

	t.Run("provably not_charged transport/unknown failure allows manual retry while keeping auth and param guards", func(t *testing.T) {
		for _, tc := range []struct {
			name      string
			stage     string
			errorMsg  string
			errorCode string
			outcome   *model.TaskOutcome
			wantOK    bool
		}{
			{
				name:      "not_charged network allows retry",
				stage:     "任务失败",
				errorMsg:  "网络连接中断",
				errorCode: "network",
				outcome:   &model.TaskOutcome{Phase: "failed", Regenerate: "allowed", Reason: ReasonNotCharged},
				wantOK:    true,
			},
			{
				name:      "not_charged unknown allows retry",
				stage:     "任务失败",
				errorMsg:  "未知错误",
				errorCode: "unknown",
				outcome:   &model.TaskOutcome{Phase: "failed", Regenerate: "allowed", Reason: ReasonNotCharged},
				wantOK:    true,
			},
			{
				name:      "not_charged submission_unknown stage allows retry",
				stage:     "submission_unknown",
				errorMsg:  "提交结果尚未确认",
				errorCode: "submission_uncertain",
				outcome:   &model.TaskOutcome{Phase: "failed", Regenerate: "allowed", Reason: ReasonNotCharged},
				wantOK:    true,
			},
			{
				name:      "uncertain network without not_charged still blocks retry",
				stage:     "任务失败",
				errorMsg:  "网络连接中断",
				errorCode: "network",
				outcome:   &model.TaskOutcome{Phase: "failed", Regenerate: "confirm", Reason: "task_failed"},
				wantOK:    false,
			},
			{
				name:      "not_charged invalid_params still blocks retry",
				stage:     "任务失败",
				errorMsg:  "参数不合法",
				errorCode: "invalid_params",
				outcome:   &model.TaskOutcome{Phase: "failed", Regenerate: "allowed", Reason: ReasonNotCharged},
				wantOK:    false,
			},
			{
				name:      "not_charged auth without credential refresh still blocks retry",
				stage:     "任务失败",
				errorMsg:  "认证失败",
				errorCode: "auth",
				outcome:   &model.TaskOutcome{Phase: "failed", Regenerate: "allowed", Reason: ReasonNotCharged},
				wantOK:    false,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				store := newMemStore()
				secrets := &refreshingSecrets{baseURL: beeftv.ProductionOrigin, apiKey: "fresh-key"}
				outcome := tc.outcome
				svc := domainService(store, func(d *Dependencies) {
					d.Secrets = secrets
					d.Failures = realPersistedFailures{}
					d.Present = outcomePresenter{outcome: outcome}
				})
				store.tasks["t-case"] = model.Task{
					ID: "t-case", UserID: "user", Type: "canvas_video", Status: model.TaskStatusFailed,
					Stage: tc.stage, Error: tc.errorMsg, ErrorCode: tc.errorCode,
					InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","baseUrl":"https://beeftv.app","apiKey":"enc:old-key","model":"seedance-2.0-fast"}}`,
				}
				retried, err := svc.Retry("user", "t-case")
				if tc.wantOK {
					if err != nil {
						t.Fatalf("expected retry to succeed, got %v", err)
					}
					if retried == nil || retried.Status != model.TaskStatusQueued {
						t.Fatalf("expected queued task, got %#v", retried)
					}
				} else if err == nil {
					t.Fatalf("expected retry to be blocked, got success: %#v", retried)
				}
			})
		}
	})
}

type outcomePresenter struct {
	outcome *model.TaskOutcome
}

type realPersistedFailures struct{}

func (realPersistedFailures) BlocksRetry(message, stage, errorCode string) bool {
	return generation.PersistedFailureBlocksRetry(message, stage, errorCode)
}

func (realPersistedFailures) IsModeration(message string) bool {
	return generation.IsContentModerationFailure(message)
}

func (realPersistedFailures) Category(message, stage, errorCode string) generation.FailureCategory {
	return generation.PersistedTaskCategory(message, stage, errorCode)
}

func (realPersistedFailures) UserMessage(message string) string {
	return generation.ClassifyText(message).UserMessage()
}

func (p outcomePresenter) Task(task model.Task) *model.Task {
	copyTask := task
	if p.outcome != nil {
		copyOutcome := *p.outcome
		copyTask.Outcome = &copyOutcome
	}
	return &copyTask
}

func (p outcomePresenter) Summaries(tasks []model.Task) []Summary { return nil }
func (p outcomePresenter) Logs(logs []model.TaskLog) []model.TaskLog {
	return logs
}

func TestPersistedFailureViewPreservesCertificateClockCopy(t *testing.T) {
	live := generation.ClassifyError(generation.RequestNotSentError{
		Cause: x509.CertificateInvalidError{Reason: x509.Expired},
	})
	want := live.UserMessage()
	if !strings.Contains(want, "系统日期或时间") {
		t.Fatalf("unexpected live message: %q", want)
	}
	for _, tc := range []struct {
		name      string
		stage     string
		errorCode string
	}{
		{name: "failed stage with code", stage: "任务失败", errorCode: "request_not_sent"},
		{name: "request_not_sent stage with code", stage: taskruntime.StageRequestNotSent, errorCode: "request_not_sent"},
		{name: "legacy empty code", stage: "任务失败", errorCode: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			msg, code := PersistedFailureView(want, tc.stage, tc.errorCode)
			if msg != want || code != "request_not_sent" {
				t.Fatalf("PersistedFailureView(%q, %q) = (%q, %q), want (%q, %q)", tc.stage, tc.errorCode, msg, code, want, "request_not_sent")
			}
		})
	}
}
