package taskruntime

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
)

// Runtime 拥有任务领取循环、槽位/任务租约续期、有界并发、排空和已领取任务的执行窗口。
// 供应商协议与终态业务策略不进入本包。终态写入由执行适配器负责，运行时不会把 Applied 改成 true。
type Runtime struct {
	worker      WorkerHost
	repo        Repository
	coordinator Coordinator
	policy      Policy
	executor    Executor
	cancels     CancelRegistry
	logf        func(string, ...any)
	onExecError func(*model.Task, error)
	cfg         Config
	closed      atomic.Bool
	looping     atomic.Bool
	activeMu    sync.Mutex
	activeTasks map[string]struct{}
}

// Deps 是运行时端口。Worker 必须是进程里那一个 platform.Worker，不能再造一套生命周期。
type Deps struct {
	Worker      WorkerHost
	Repository  Repository
	Coordinator Coordinator
	Policy      Policy
	Executor    Executor
	Cancels     CancelRegistry
	Logger      func(string, ...any)
	OnExecError func(*model.Task, error)
	Config      Config
}

func New(deps Deps) *Runtime {
	if deps.Logger == nil {
		deps.Logger = log.Printf
	}
	return &Runtime{
		worker:      deps.Worker,
		repo:        deps.Repository,
		coordinator: deps.Coordinator,
		policy:      deps.Policy,
		executor:    deps.Executor,
		cancels:     deps.Cancels,
		logf:        deps.Logger,
		onExecError: deps.OnExecError,
		cfg:         deps.Config.withDefaults(),
		activeTasks: map[string]struct{}{},
	}
}

func (c Config) withDefaults() Config {
	if c.SlotScope == "" {
		c.SlotScope = "workers"
	}
	if c.SlotTTL <= 0 {
		c.SlotTTL = time.Minute
	}
	if c.TaskLeaseTTL <= 0 {
		c.TaskLeaseTTL = 45 * time.Second
	}
	if c.ClaimTimeout <= 0 {
		c.ClaimTimeout = 5 * time.Second
	}
	if c.RenewInterval <= 0 {
		c.RenewInterval = 15 * time.Second
	}
	if c.DispatchInterval <= 0 {
		c.DispatchInterval = 2 * time.Second
	}
	if c.MaxSlots <= 0 {
		c.MaxSlots = 999
	}
	workerID := c.WorkerID
	if c.NewOwner == nil {
		c.NewOwner = func() string {
			id := kernel.NewID()
			if strings.TrimSpace(workerID) == "" {
				return id
			}
			return workerID + ":" + id
		}
	}
	return c
}

func (r *Runtime) slotLimit(concurrency int) int {
	if concurrency < 1 {
		return 0
	}
	if r.cfg.MaxSlots > 0 && concurrency > r.cfg.MaxSlots {
		return r.cfg.MaxSlots
	}
	return concurrency
}

// Start 启动共享 Worker 并挂上领取循环。重复调用是幂等的。
func (r *Runtime) Start() (context.Context, bool) {
	if r == nil || r.closed.Load() || r.worker == nil {
		return nil, false
	}
	ctx, started := r.worker.Start()
	if !started {
		return ctx, false
	}
	if !r.StartLoop() {
		return ctx, false
	}
	return ctx, true
}

// StartLoop 在调用方已经 Start 共享 Worker 之后挂上领取循环。
// 并发重复调用只启动一条循环；dispatchLoop 退出后（Stop 等待 wg 之后）可以再次启动。
func (r *Runtime) StartLoop() bool {
	if r == nil || r.closed.Load() || r.worker == nil {
		return false
	}
	if !r.looping.CompareAndSwap(false, true) {
		return false
	}
	if !r.worker.GoLoop(r.dispatchLoop) {
		r.looping.Store(false)
		return false
	}
	return true
}

// Close 禁止再领取或派发新任务。进行中的执行仍由共享 Worker.Stop 等待。
func (r *Runtime) Close() {
	if r == nil {
		return
	}
	r.closed.Store(true)
}

func (r *Runtime) Closed() bool {
	return r != nil && r.closed.Load()
}

// Dispatch 同步跑一轮领取。测试用它避免等待调度 tick。
func (r *Runtime) Dispatch(ctx context.Context) {
	if r == nil {
		return
	}
	r.dispatch(ctx, make(chan struct{}, r.cfg.MaxSlots))
}

func (r *Runtime) markActive(taskID string) bool {
	if !r.cfg.SingleProcess {
		return true
	}
	r.activeMu.Lock()
	defer r.activeMu.Unlock()
	if r.activeTasks == nil {
		r.activeTasks = map[string]struct{}{}
	}
	if _, exists := r.activeTasks[taskID]; exists {
		return false
	}
	r.activeTasks[taskID] = struct{}{}
	return true
}

func (r *Runtime) unmarkActive(taskID string) {
	if !r.cfg.SingleProcess {
		return
	}
	r.activeMu.Lock()
	delete(r.activeTasks, taskID)
	r.activeMu.Unlock()
}

func (r *Runtime) activeTaskIDs() []string {
	r.activeMu.Lock()
	defer r.activeMu.Unlock()
	if len(r.activeTasks) == 0 {
		return nil
	}
	ids := make([]string, 0, len(r.activeTasks))
	for id := range r.activeTasks {
		ids = append(ids, id)
	}
	return ids
}

func (r *Runtime) claimNext(ctx context.Context, owner string) (*model.Task, error) {
	if r.cfg.SingleProcess {
		if exRepo, ok := r.repo.(ExcludingRepository); ok {
			return exRepo.ClaimNextExcluding(ctx, owner, r.cfg.TaskLeaseTTL, r.activeTaskIDs())
		}
	}
	return r.repo.ClaimNext(ctx, owner, r.cfg.TaskLeaseTTL)
}

// ProcessOne 领取并执行一条任务，不占用全局槽位。调用方取消会取消这次执行窗口。
// 生产领取循环把执行挂在 Background 上：BeginDrain 停发新任务并取消循环，
// 进行中的执行仍跑完，由 platform.Worker.Stop 先排空再有界等待。
func (r *Runtime) ProcessOne(ctx context.Context) Outcome {
	if r == nil || r.closed.Load() {
		return Outcome{Kind: KindFailed, Err: errors.New("任务运行时已关闭")}
	}
	if r.repo == nil {
		return Outcome{Kind: KindFailed, Err: errors.New("任务仓库未初始化")}
	}
	owner := r.cfg.NewOwner()
	task, err := r.claimNext(ctx, owner)
	if err != nil || task == nil {
		return Outcome{Err: err}
	}
	if !r.markActive(task.ID) {
		_ = r.repo.ReleaseLease(task.ID, task.LeaseOwner)
		return Outcome{}
	}
	defer r.unmarkActive(task.ID)
	return r.runClaimed(ctx, task, nil)
}

func (r *Runtime) dispatchLoop(ctx context.Context) {
	defer r.looping.Store(false)
	slots := make(chan struct{}, r.cfg.MaxSlots)
	r.dispatch(ctx, slots)
	ticker := time.NewTicker(r.cfg.DispatchInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			r.dispatch(ctx, slots)
		}
	}
}

func (r *Runtime) dispatch(ctx context.Context, slots chan struct{}) {
	if r.closed.Load() || ctx.Err() != nil || r.worker == nil || r.worker.IsDraining() {
		return
	}
	if r.policy == nil {
		r.logf("task dispatch paused: stage=runtime_policy worker_id=%s error=%v", r.cfg.WorkerID, errors.New("调度策略未初始化"))
		return
	}
	concurrency, err := r.policy.WorkerConcurrency(ctx)
	if err != nil {
		r.logf("task dispatch paused: stage=runtime_policy worker_id=%s error=%v", r.cfg.WorkerID, err)
		return
	}
	concurrency = r.slotLimit(concurrency)
	if concurrency < 1 {
		return
	}
	for len(slots) < concurrency {
		if r.closed.Load() || ctx.Err() != nil || r.worker.IsDraining() {
			return
		}
		if r.coordinator == nil {
			r.logf("task dispatch paused: stage=global_slot worker_id=%s error=%v", r.cfg.WorkerID, errors.New("运行时协调器未初始化"))
			return
		}
		slot, acquired, err := r.coordinator.AcquireLease(ctx, r.cfg.SlotScope, concurrency, r.cfg.SlotTTL)
		if err != nil || !acquired {
			if err != nil {
				r.logf("task dispatch paused: stage=global_slot worker_id=%s error=%v", r.cfg.WorkerID, err)
			}
			return
		}
		claimCtx, cancelClaim := context.WithTimeout(ctx, r.cfg.ClaimTimeout)
		task, err := r.claimNext(claimCtx, slot.Token())
		cancelClaim()
		if err != nil || task == nil {
			slot.Release()
			if err != nil {
				r.logf("task dispatch paused: stage=claim worker_id=%s error=%v", r.cfg.WorkerID, err)
			}
			return
		}
		if !r.markActive(task.ID) {
			slot.Release()
			_ = r.repo.ReleaseLease(task.ID, task.LeaseOwner)
			return
		}
		if !r.reserveSlot(ctx, slots) {
			r.unmarkActive(task.ID)
			slot.Release()
			_ = r.repo.ReleaseLease(task.ID, task.LeaseOwner)
			return
		}
		started := r.worker.GoTask(func() {
			defer func() { r.unmarkActive(task.ID); <-slots; slot.Release() }()
			// 生产执行不绑定 worker 循环 ctx：BeginDrain 取消循环，但不取消进行中的执行。
			outcome := r.runClaimed(context.Background(), task, slot)
			if outcome.Err != nil && !outcome.Applied && r.onExecError != nil {
				r.onExecError(task, outcome.Err)
			}
		})
		if !started {
			r.unmarkActive(task.ID)
			<-slots
			slot.Release()
			_ = r.repo.ReleaseLease(task.ID, task.LeaseOwner)
			return
		}
	}
}

func (r *Runtime) reserveSlot(ctx context.Context, slots chan struct{}) bool {
	if ctx.Err() != nil {
		return false
	}
	select {
	case slots <- struct{}{}:
		if ctx.Err() != nil {
			<-slots
			return false
		}
		return true
	case <-ctx.Done():
		return false
	}
}

func (r *Runtime) runClaimed(parent context.Context, task *model.Task, slot SlotLease) Outcome {
	if r.closed.Load() {
		if r.repo != nil && task != nil {
			_ = r.repo.ReleaseLease(task.ID, task.LeaseOwner)
		}
		return Outcome{Kind: KindFailed, Err: errors.New("任务运行时已关闭")}
	}
	timeout := 15 * time.Minute
	if r.policy != nil {
		value, err := r.policy.ExecutionTimeout(context.Background(), task.Type)
		if err != nil {
			if r.repo != nil && task != nil {
				_ = r.repo.ReleaseLease(task.ID, task.LeaseOwner)
			}
			return Outcome{Kind: KindFailed, Err: err}
		}
		timeout = value
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	session := newSession(ctx, task)
	if r.cancels != nil {
		r.cancels.Register(task.ID, cancel)
		defer r.cancels.Unregister(task.ID)
	}
	stopRenew := make(chan struct{})
	var renewers sync.WaitGroup
	renewers.Add(1)
	go func() {
		defer renewers.Done()
		r.renewLoop(ctx, cancel, task, slot, session, stopRenew)
	}()
	defer func() {
		close(stopRenew)
		renewers.Wait()
	}()
	if r.executor == nil {
		return Outcome{Kind: KindFailed, Err: errors.New("任务执行器未初始化")}
	}
	outcome := r.executor.Execute(session)
	return r.finish(session, outcome)
}

func (r *Runtime) renewLoop(ctx context.Context, cancel context.CancelFunc, task *model.Task, slot SlotLease, session *session, stop <-chan struct{}) {
	ticker := time.NewTicker(r.cfg.RenewInterval)
	defer ticker.Stop()
	taskID, owner := task.ID, task.LeaseOwner
	leaseDeadline := time.Now().Add(r.cfg.TaskLeaseTTL)
	if task != nil && task.LeaseExpiresAt != nil && !task.LeaseExpiresAt.IsZero() {
		leaseDeadline = *task.LeaseExpiresAt
	}
	var retryCh <-chan time.Time
	renewOnce := func() bool {
		timeout := 5 * time.Second
		if !r.cfg.SingleProcess {
			if remaining := time.Until(leaseDeadline); remaining > 0 && remaining < timeout {
				timeout = remaining
			}
		}
		renewCtx, cancelRenew := context.WithTimeout(ctx, timeout)
		var err error
		if slot != nil {
			err = slot.Renew(renewCtx)
		}
		if err == nil && r.repo != nil {
			err = r.repo.RenewLease(renewCtx, taskID, owner, r.cfg.TaskLeaseTTL)
		}
		cancelRenew()
		if err == nil {
			leaseDeadline = time.Now().Add(r.cfg.TaskLeaseTTL)
			retryCh = nil
			return true
		}
		if r.cfg.SingleProcess {
			if ctx.Err() == nil && !errors.Is(err, ErrLeaseLost) {
				retryDelay := min(r.cfg.RenewInterval, max(5*time.Millisecond, r.cfg.TaskLeaseTTL/3))
				retryCh = time.After(retryDelay)
				return true
			}
		} else if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, ErrLeaseLost) && time.Now().Before(leaseDeadline) {
			retryDelay := min(r.cfg.RenewInterval, max(5*time.Millisecond, time.Until(leaseDeadline)/3))
			retryCh = time.After(retryDelay)
			return true
		}
		session.markLost(err)
		cancel()
		return false
	}
	for {
		select {
		case <-ticker.C:
			if !renewOnce() {
				return
			}
		case <-retryCh:
			if !renewOnce() {
				return
			}
		case <-stop:
			return
		case <-ctx.Done():
			return
		}
	}
}

func (r *Runtime) finish(session *session, outcome Outcome) Outcome {
	if lost := session.LostErr(); lost != nil {
		if outcome.Applied {
			return outcome
		}
		if outcome.Kind == KindCompleted {
			if outcome.ProviderAccepted {
				return Outcome{Kind: KindUncertain, Err: fmt.Errorf("任务租约失效，停止保存上游结果：%w", lost), ProviderAccepted: true}
			}
			return Outcome{Kind: KindLeaseLost, Err: fmt.Errorf("任务租约失效，停止保存上游结果：%w", lost)}
		}
		return outcome
	}
	return outcome
}
