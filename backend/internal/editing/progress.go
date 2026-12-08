package editing

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultRenderStallTimeout = 3 * time.Minute
	renderProgressMin         = 30
	renderProgressMax         = 84
	renderProgressThrottle    = time.Second
	progressLineMaxBytes      = 4096
)

type ffmpegProgressSnapshot struct {
	sawProgress bool
	frame       int64
	outTimeUs   int64
}

// ffmpegProgressMonitor parses FFmpeg `-progress pipe:1` key=value blocks,
// forwards throttled 30%..84% progress updates, and triggers abort when
// frame/out_time/size stop advancing for stallTimeout.
type ffmpegProgressMonitor struct {
	mu              sync.Mutex
	planDurationUs  int64
	stallTimeout    time.Duration
	now             func() time.Time
	onProgress      func(percent int) error
	onAbort         func()
	lineBuf         []byte
	curFrame        int64
	curOutTimeUs    int64
	curTotalSize    int64
	hasCurFrame     bool
	hasCurOutTime   bool
	hasCurOutTimeUS bool
	hasCurSize      bool
	sawProgress     bool
	finished        bool
	stalled         bool
	lastFrame       int64
	lastOutTimeUs   int64
	lastTotalSize   int64
	lastAdvanceAt   time.Time
	lastReportAt    time.Time
	lastReportedPct int
	progressErr     error
}

func newFFmpegProgressMonitor(
	planDurationMs int64,
	stallTimeout time.Duration,
	onProgress func(percent int) error,
	onAbort func(),
) *ffmpegProgressMonitor {
	now := time.Now
	return &ffmpegProgressMonitor{
		planDurationUs:  max(int64(0), planDurationMs) * 1000,
		stallTimeout:    stallTimeout,
		now:             now,
		onProgress:      onProgress,
		onAbort:         onAbort,
		lastFrame:       -1,
		lastOutTimeUs:   -1,
		lastTotalSize:   -1,
		lastAdvanceAt:   now(),
		lastReportedPct: renderProgressMin,
	}
}

func (m *ffmpegProgressMonitor) Write(p []byte) (int, error) {
	if m == nil || len(p) == 0 {
		return len(p), nil
	}
	for _, b := range p {
		if b == '\n' {
			line := strings.TrimSuffix(string(m.lineBuf), "\r")
			m.lineBuf = m.lineBuf[:0]
			m.handleLine(line)
			continue
		}
		if len(m.lineBuf) < progressLineMaxBytes {
			m.lineBuf = append(m.lineBuf, b)
		}
	}
	return len(p), nil
}

func (m *ffmpegProgressMonitor) handleLine(line string) {
	key, rawVal, ok := strings.Cut(strings.TrimSpace(line), "=")
	if !ok {
		return
	}
	key = strings.TrimSpace(key)
	val := strings.TrimSpace(rawVal)

	m.mu.Lock()
	switch key {
	case "frame":
		if n, err := strconv.ParseInt(val, 10, 64); err == nil && n >= 0 {
			m.curFrame = n
			m.hasCurFrame = true
		}
		m.mu.Unlock()
		return
	case "out_time_us":
		if n, err := strconv.ParseInt(val, 10, 64); err == nil && n >= 0 {
			m.curOutTimeUs = n
			m.hasCurOutTime = true
			m.hasCurOutTimeUS = true
		}
		m.mu.Unlock()
		return
	case "out_time_ms":
		// FFmpeg's -progress out_time_ms is emitted in microseconds too;
		// only use it when out_time_us has not populated this block.
		if !m.hasCurOutTimeUS {
			if n, err := strconv.ParseInt(val, 10, 64); err == nil && n >= 0 {
				m.curOutTimeUs = n
				m.hasCurOutTime = true
			}
		}
		m.mu.Unlock()
		return
	case "total_size":
		if n, err := strconv.ParseInt(val, 10, 64); err == nil && n >= 0 {
			m.curTotalSize = n
			m.hasCurSize = true
		}
		m.mu.Unlock()
		return
	case "progress":
		now := m.now()
		m.sawProgress = true
		advanced := false
		if m.hasCurFrame && m.curFrame > m.lastFrame {
			m.lastFrame = m.curFrame
			advanced = true
		}
		if m.hasCurOutTime && m.curOutTimeUs > m.lastOutTimeUs {
			m.lastOutTimeUs = m.curOutTimeUs
			advanced = true
		}
		if m.hasCurSize && m.curTotalSize > m.lastTotalSize {
			m.lastTotalSize = m.curTotalSize
			advanced = true
		}
		if advanced {
			m.lastAdvanceAt = now
		}
		isEnd := val == "end"
		if isEnd {
			m.finished = true
		}
		m.curFrame, m.curOutTimeUs, m.curTotalSize = 0, 0, 0
		m.hasCurFrame, m.hasCurOutTime, m.hasCurOutTimeUS, m.hasCurSize = false, false, false, false

		var (
			reportPct int
			cb        func(int) error
		)
		if m.onProgress != nil && m.progressErr == nil && !m.stalled {
			pct := m.computePercentLocked(isEnd)
			if pct > m.lastReportedPct && (isEnd || m.lastReportAt.IsZero() || now.Sub(m.lastReportAt) >= renderProgressThrottle) {
				m.lastReportedPct = pct
				m.lastReportAt = now
				reportPct = pct
				cb = m.onProgress
			}
		}
		m.mu.Unlock()

		if cb != nil {
			if err := cb(reportPct); err != nil {
				m.mu.Lock()
				shouldAbort := m.progressErr == nil
				if shouldAbort {
					m.progressErr = err
				}
				abort := m.onAbort
				m.mu.Unlock()
				if shouldAbort && abort != nil {
					abort()
				}
			}
		}
		return
	default:
		m.mu.Unlock()
	}
}

func (m *ffmpegProgressMonitor) computePercentLocked(isEnd bool) int {
	if m.planDurationUs <= 0 || m.lastOutTimeUs <= 0 {
		if isEnd {
			return renderProgressMax
		}
		return m.lastReportedPct
	}
	ratio := float64(m.lastOutTimeUs) / float64(m.planDurationUs)
	if ratio < 0 {
		ratio = 0
	}
	if ratio > 1 || isEnd {
		ratio = 1
	}
	span := float64(renderProgressMax - renderProgressMin)
	return renderProgressMin + int(math.Round(ratio*span))
}

func (m *ffmpegProgressMonitor) checkStall() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.finished || m.stalled || m.progressErr != nil || m.stallTimeout <= 0 {
		return false
	}
	if m.now().Sub(m.lastAdvanceAt) < m.stallTimeout {
		return false
	}
	m.stalled = true
	return true
}

func (m *ffmpegProgressMonitor) startWatchdog() func() {
	if m == nil || m.stallTimeout <= 0 {
		return func() {}
	}
	interval := m.stallTimeout / 4
	if interval > 5*time.Second {
		interval = 5 * time.Second
	}
	if interval < 20*time.Millisecond {
		interval = 20 * time.Millisecond
	}
	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if m.checkStall() {
					if m.onAbort != nil {
						m.onAbort()
					}
					return
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			m.mu.Lock()
			m.finished = true
			m.mu.Unlock()
			close(done)
			<-stopped
		})
	}
}

func (m *ffmpegProgressMonitor) ProgressError() error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.progressErr
}

func (m *ffmpegProgressMonitor) StallError() error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	stalled := m.stalled
	snap := ffmpegProgressSnapshot{
		sawProgress: m.sawProgress,
		frame:       m.lastFrame,
		outTimeUs:   m.lastOutTimeUs,
	}
	timeout := m.stallTimeout
	m.mu.Unlock()
	if !stalled {
		return nil
	}
	if snap.sawProgress && (snap.outTimeUs >= 0 || snap.frame >= 0) {
		frame := max(int64(0), snap.frame)
		return fmt.Errorf("ffmpeg 渲染长时间无进展（连续 %s 未推进，停在 %s / 第 %d 帧），已中止任务",
			formatStallDuration(timeout), formatProgressClock(snap.outTimeUs), frame)
	}
	return fmt.Errorf("ffmpeg 渲染长时间无进展（连续 %s 无输出），已中止任务", formatStallDuration(timeout))
}

func formatStallDuration(d time.Duration) string {
	if d >= time.Second {
		return d.Round(time.Second).String()
	}
	return d.Round(time.Millisecond).String()
}

func formatProgressClock(us int64) string {
	if us < 0 {
		return "00:00.00"
	}
	totalCenti := us / 10_000
	centi := totalCenti % 100
	totalSec := totalCenti / 100
	sec := totalSec % 60
	totalMin := totalSec / 60
	if totalMin >= 60 {
		return fmt.Sprintf("%02d:%02d:%02d.%02d", totalMin/60, totalMin%60, sec, centi)
	}
	return fmt.Sprintf("%02d:%02d.%02d", totalMin, sec, centi)
}
