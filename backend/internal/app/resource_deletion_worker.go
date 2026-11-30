package app

import "context"

func (s *Service) startResourceDeletionWorker(ctx context.Context) {
	s.resourceDomain().StartDeletionWorker(ctx, s.runWorkerLoop)
}
