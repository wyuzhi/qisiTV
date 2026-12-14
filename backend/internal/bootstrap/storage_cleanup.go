package bootstrap

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"

	"qisitv/backend/internal/app"
	"qisitv/backend/internal/repository"
	"qisitv/backend/internal/storagecleanup"
)

func wireStorageCleanup(
	dataDir string,
	repo *repository.Repository,
	svc *app.Service,
) (*storagecleanup.Service, *atomic.Bool) {
	migratingFlag := &atomic.Bool{}
	svc.ResourceService().SetCleanupBusyChecker(func() bool {
		return migratingFlag.Load() || svc.IsDraining()
	})
	svc.PlaybackService().SetOrphanChecker(repo)
	cleanupSvc := storagecleanup.New(storagecleanup.Options{
		DataDir:         dataDir,
		Repo:            repo,
		Assets:          svc.ResourceService(),
		Playback:        svc.PlaybackService(),
		MigrationActive: func() bool { return migratingFlag.Load() || svc.IsDraining() },
	})
	return cleanupSvc, migratingFlag
}

func (r *Runtime) PrepareStorageMigration(ctx context.Context) (func(), error) {
	if r == nil {
		return nil, errors.New("运行时未初始化")
	}
	if r.migratingFlag != nil {
		r.migratingFlag.Store(true)
	}
	resume, err := r.service.PrepareStorageMigration(ctx)
	if err != nil {
		if r.migratingFlag != nil {
			r.migratingFlag.Store(false)
		}
		return nil, err
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			defer func() {
				if r.migratingFlag != nil {
					r.migratingFlag.Store(false)
				}
			}()
			if resume != nil {
				resume()
			}
		})
	}, nil
}
