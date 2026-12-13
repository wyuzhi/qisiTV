package cloudsync

import (
	"io"
	"sync"
)

const (
	// DefaultTransferConcurrency is how many blobs move at once when no
	// preference is available. Settings clamp the user value to 1..12.
	DefaultTransferConcurrency = 6
	MinTransferConcurrency     = 1
	MaxTransferConcurrency     = 12
)

// Progress is a point-in-time view of the blob transfer currently running.
// Bytes count data that has crossed the wire; blobs the cloud already holds
// (or the local disk already has) are counted as done immediately.
type Progress struct {
	Active         bool   `json:"active"`
	Direction      string `json:"direction,omitempty"` // "push" | "pull"
	CompletedBlobs int    `json:"completedBlobs"`
	TotalBlobs     int    `json:"totalBlobs"`
	CompletedBytes int64  `json:"completedBytes"`
	TotalBytes     int64  `json:"totalBytes"`
}

type progressTracker struct {
	mu    sync.Mutex
	runID uint64
	p     Progress
}

type progressRun struct {
	tracker *progressTracker
	id      uint64
}

func (t *progressTracker) begin(direction string, totalBlobs int, totalBytes int64) progressRun {
	t.mu.Lock()
	t.runID++
	id := t.runID
	t.p = Progress{Active: true, Direction: direction, TotalBlobs: totalBlobs, TotalBytes: totalBytes}
	t.mu.Unlock()
	return progressRun{tracker: t, id: id}
}

func (r progressRun) addBytes(n int64) {
	if r.tracker == nil || n <= 0 {
		return
	}
	r.tracker.mu.Lock()
	if r.tracker.runID == r.id && r.tracker.p.Active {
		r.tracker.p.CompletedBytes += n
	}
	r.tracker.mu.Unlock()
}

// blobDone marks one blob finished. skippedBytes is the size of blobs that did
// not need a transfer (already present), so the bar still reaches 100%.
func (r progressRun) blobDone(skippedBytes int64) {
	if r.tracker == nil {
		return
	}
	r.tracker.mu.Lock()
	if r.tracker.runID == r.id && r.tracker.p.Active {
		r.tracker.p.CompletedBlobs++
		r.tracker.p.CompletedBytes += skippedBytes
	}
	r.tracker.mu.Unlock()
}

func (r progressRun) end() {
	if r.tracker == nil {
		return
	}
	r.tracker.mu.Lock()
	if r.tracker.runID == r.id {
		r.tracker.p.Active = false
	}
	r.tracker.mu.Unlock()
}

func (t *progressTracker) snapshot() Progress {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.p
}

// Progress returns the live blob transfer progress.
func (s *Service) Progress() Progress {
	if s == nil {
		return Progress{}
	}
	return s.progress.snapshot()
}

// SetConcurrencyProvider wires the user preference that decides how many blobs
// transfer at once. The provider is read for every transfer, so changes apply
// without a restart.
func (s *Service) SetConcurrencyProvider(provider func() int) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.concurrencyProvider = provider
	s.mu.Unlock()
}

func (s *Service) transferConcurrency() int {
	s.mu.RLock()
	provider := s.concurrencyProvider
	s.mu.RUnlock()
	n := DefaultTransferConcurrency
	if provider != nil {
		n = provider()
	}
	if n < MinTransferConcurrency || n > MaxTransferConcurrency {
		return DefaultTransferConcurrency
	}
	return n
}

type countingReader struct {
	r       io.Reader
	onBytes func(int64)
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if n > 0 {
		c.onBytes(int64(n))
	}
	return n, err
}

type countingWriter func(int64)

func (w countingWriter) Write(p []byte) (int, error) {
	w(int64(len(p)))
	return len(p), nil
}
