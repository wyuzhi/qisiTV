package beeftv

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"
)

// IsUserConcurrencyLimitError reports a pre-handler HTTP 429 rejection from
// BeefTV's per-account or per-external-API-key in-flight concurrency limits
// (both reject before any task or quota reservation exists). Because the limiter
// rejects before task creation or quota reservation and every retry reuses the
// exact same frozen Idempotency-Key request, callers can safely queue and retry.
func IsUserConcurrencyLimitError(err error) bool {
	var httpErr *MediaHTTPError
	if !errors.As(err, &httpErr) || httpErr == nil || httpErr.StatusCode != http.StatusTooManyRequests {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(httpErr.TaskError.Code)) {
	case "user_concurrency_limit_reached", "external_api_concurrency_limit_reached":
		return true
	case "external_api_ipm_limit_reached", "external_api_rpm_limit_reached":
		return false
	}
	switch strings.ToLower(strings.TrimSpace(httpErr.LimitScope)) {
	case "relay-user", "external-api-concurrency":
		return true
	}
	return false
}

// IsExternalAPIRateLimitError reports a pre-handler HTTP 429 rejection from
// BeefTV's per-minute external API IPM or RPM limiters. Those limiters also
// reject before any task or quota reservation exists, so the caller should fail
// immediately with CategoryThrottled rather than entering the concurrency queue
// or polling GET /v1/media/tasks/{ref} until 404.
func IsExternalAPIRateLimitError(err error) bool {
	var httpErr *MediaHTTPError
	if !errors.As(err, &httpErr) || httpErr == nil || httpErr.StatusCode != http.StatusTooManyRequests {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(httpErr.TaskError.Code)) {
	case "external_api_ipm_limit_reached", "external_api_rpm_limit_reached":
		return true
	case "user_concurrency_limit_reached", "external_api_concurrency_limit_reached":
		return false
	}
	switch strings.ToLower(strings.TrimSpace(httpErr.LimitScope)) {
	case "external-api-ipm", "external-api-rpm":
		return true
	}
	return false
}

// IsPreHandlerMediaLimitError reports a BeefTV gateway 429 that is guaranteed
// to have rejected the submission before task creation or quota reservation.
func IsPreHandlerMediaLimitError(err error) bool {
	return IsUserConcurrencyLimitError(err) || IsExternalAPIRateLimitError(err)
}

var (
	mediaUserConcurrencyBaseDelay = 1 * time.Second
	mediaUserConcurrencyMaxDelay  = 5 * time.Second
	mediaUserConcurrencyMaxWait   = 5 * time.Minute
	mediaUserConcurrencyJitter    = func(d time.Duration) time.Duration {
		if d <= 0 {
			return d
		}
		// Spread concurrent retries across [0.8x, 1.2x] to avoid synchronized waves.
		factor := 0.8 + rand.Float64()*0.4
		return max(time.Millisecond, time.Duration(float64(d)*factor))
	}
)

func userConcurrencyRetryDelay(attempt int, retryAfter time.Duration) time.Duration {
	base := mediaUserConcurrencyBaseDelay
	if base <= 0 {
		base = time.Second
	}
	if retryAfter > base {
		base = retryAfter
	}
	delay := base
	for i := 0; i < min(max(attempt, 0), 3); i++ {
		delay = delay * 3 / 2
		if mediaUserConcurrencyMaxDelay > 0 && delay >= mediaUserConcurrencyMaxDelay {
			delay = mediaUserConcurrencyMaxDelay
			break
		}
	}
	if mediaUserConcurrencyMaxDelay > 0 && delay > mediaUserConcurrencyMaxDelay {
		delay = mediaUserConcurrencyMaxDelay
	}
	if mediaUserConcurrencyJitter != nil {
		delay = mediaUserConcurrencyJitter(delay)
	}
	if retryAfter > delay {
		delay = retryAfter
	}
	return delay
}

func (c *MediaClient) submitFrozenWithConcurrencyQueue(
	ctx context.Context,
	req *http.Request,
	request MediaRequest,
) (result map[string]any, done bool, err error) {
	var frozenBody []byte
	if req.Body != nil {
		frozenBody, err = io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return nil, true, err
		}
	}
	frozenURL := req.URL.String()
	frozenHeader := req.Header.Clone()
	queueStartedAt := time.Now()
	for attempt := 0; ; attempt++ {
		attemptReq, buildErr := http.NewRequestWithContext(req.Context(), http.MethodPost, frozenURL, bytes.NewReader(frozenBody))
		if buildErr != nil {
			return nil, true, buildErr
		}
		attemptReq.Header = frozenHeader.Clone()
		attemptReq.ContentLength = int64(len(frozenBody))
		attemptReq.GetBody = nil

		data, _, sendErr := c.send(attemptReq, 4<<20)
		if sendErr == nil {
			task, decodeErr := decodeMediaTask(data, request.TaskRef, request.MediaType)
			if decodeErr == nil && c.Project != nil {
				c.Project(ctx, task)
			}
			if decodeErr == nil && task.Status == "completed" {
				res, resErr := c.Result(ctx, task, false)
				return res, true, resErr
			}
			if decodeErr == nil && task.Status == "failed" {
				return nil, true, task.failure()
			}
			return nil, false, nil
		}
		if IsUserConcurrencyLimitError(sendErr) {
			if ctx.Err() != nil {
				return nil, true, ctx.Err()
			}
			maxWait := mediaUserConcurrencyMaxWait
			elapsed := time.Since(queueStartedAt)
			if maxWait > 0 && elapsed >= maxWait {
				return nil, true, sendErr
			}
			var httpErr *MediaHTTPError
			_ = errors.As(sendErr, &httpErr)
			retryAfter := time.Duration(0)
			if httpErr != nil {
				retryAfter = httpErr.RetryAfter
			}
			waitFor := userConcurrencyRetryDelay(attempt, retryAfter)
			if maxWait > 0 {
				if retryAfter > 0 && elapsed+retryAfter >= maxWait {
					return nil, true, sendErr
				}
				if remaining := maxWait - elapsed; waitFor > remaining {
					waitFor = remaining
				}
			}
			if waitFor <= 0 {
				return nil, true, sendErr
			}
			timer := time.NewTimer(waitFor)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, true, ctx.Err()
			case <-timer.C:
			}
			continue
		}
		if IsDefiniteMediaRejection(sendErr) || IsExternalAPIRateLimitError(sendErr) {
			return nil, true, sendErr
		}
		// Any other dispatched result (including a bare 429 or a lost response) is
		// observed by GET thereafter. Never automatically create another key here.
		return nil, false, nil
	}
}
