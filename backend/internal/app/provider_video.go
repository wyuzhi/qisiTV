package app

import (
	"context"

	"qisitv/backend/internal/generation"
)

func (s *Service) resolveVideoCapability(ctx context.Context, input *canvasGenerationInput) error {
	return generation.ResolveVideoCapability(ctx, s.repo, s.ReadLocalModelConfig, input)
}
