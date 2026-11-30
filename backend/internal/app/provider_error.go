package app

import "infinite-canvas/backend/internal/generation"

const contentModerationErrorCode = generation.ContentModerationErrorCode
const submissionUncertainRetryMessage = generation.SubmissionUncertainRetryMessage

func isContentModerationFailure(value string) bool {
	return generation.IsContentModerationFailure(value)
}
