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
	mu sync.Mutex
	p  Progress
}

func (t *progressTracker) begin(direction string, totalBlobs int, totalBytes int64) {
	t.mu.Lock()
	t.p = Progress{Active: true, Direction: direction, TotalBlobs: totalBlobs, TotalBytes: totalBytes}
	t.mu.Unlock()
}

func (t *progressTracker) addBytes(n int64) {
	if n <= 0 {
		return
	}
	t.mu.Lock()
	t.p.CompletedBytes += n
	t.mu.Unlock()
}

// blobDone marks one blob finished. skippedBytes is the size of blobs that did
// not need a transfer (already present), so the bar still reaches 100%.
func (t *progressTracker) blobDone(skippedBytes int64) {
	t.mu.Lock()
	t.p.CompletedBlobs++
	t.p.CompletedBytes += skippedBytes
	t.mu.Unlock()
}

func (t *progressTracker) end() {
	t.mu.Lock()
	t.p.Active = false
	t.mu.Unlock()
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
