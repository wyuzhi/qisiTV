package beeftv

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"sync"
	"time"
)

const (
	defaultUploadCacheMaxEntries = 512
	defaultUploadCacheTTL        = 30 * time.Minute
	uploadCacheExpiryBuffer      = 5 * time.Minute
)

type uploadCacheKey struct {
	origin  string
	keyHash string
	kind    string
	purpose string
	sha256  string
	bytes   int64
}

type uploadCacheEntry struct {
	media     UploadedMedia
	expiresAt time.Time
	lastUsed  time.Time
}

type uploadInflight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	media   UploadedMedia
	err     error
}

// UploadCache deduplicates concurrent reference uploads (singleflight) and
// caches recently completed reference URLs in memory scoped to the exact
// (origin, apiKey, kind, purpose, sha256, bytes) tuple. Failed uploads are
// never cached.
type UploadCache struct {
	mu         sync.Mutex
	maxEntries int
	maxTTL     time.Duration
	now        func() time.Time
	entries    map[uploadCacheKey]uploadCacheEntry
	inflight   map[uploadCacheKey]*uploadInflight
}

func NewUploadCache(maxEntries int, maxTTL time.Duration) *UploadCache {
	if maxEntries <= 0 {
		maxEntries = defaultUploadCacheMaxEntries
	}
	if maxTTL <= 0 {
		maxTTL = defaultUploadCacheTTL
	}
	return &UploadCache{
		maxEntries: maxEntries,
		maxTTL:     maxTTL,
		now:        time.Now,
		entries:    make(map[uploadCacheKey]uploadCacheEntry),
		inflight:   make(map[uploadCacheKey]*uploadInflight),
	}
}

func buildUploadCacheKey(baseURL, apiKey, kind, purpose, sha256Hex string, size int64) uploadCacheKey {
	keyDigest := sha256.Sum256([]byte(apiKey))
	return uploadCacheKey{
		origin:  strings.ToLower(normalizeManagedOrigin(baseURL)),
		keyHash: hex.EncodeToString(keyDigest[:]),
		kind:    strings.ToLower(strings.TrimSpace(kind)),
		purpose: strings.ToLower(strings.TrimSpace(purpose)),
		sha256:  strings.ToLower(strings.TrimSpace(sha256Hex)),
		bytes:   size,
	}
}

// Do executes upload at most once for concurrent callers sharing key, caching
// successful results up to min(maxTTL, media.ExpiresAt-5m). When the caller
// becomes the singleflight leader, takeCleanup (if non-nil) is invoked
// synchronously before starting the background upload goroutine so resource
// cleanup ownership transfers cleanly to that goroutine even if the leader
// caller cancels while other waiters remain active.
func (uc *UploadCache) Do(
	ctx context.Context,
	key uploadCacheKey,
	upload func(context.Context) (UploadedMedia, error),
	takeCleanup ...func() func(),
) (UploadedMedia, error) {
	if uc == nil {
		return upload(ctx)
	}
	if err := ctx.Err(); err != nil {
		return UploadedMedia{}, err
	}

	now := uc.now()
	uc.mu.Lock()
	if entry, ok := uc.entries[key]; ok {
		if now.Before(entry.expiresAt) {
			entry.lastUsed = now
			uc.entries[key] = entry
			uc.mu.Unlock()
			return entry.media, nil
		}
		delete(uc.entries, key)
	}

	if flight, ok := uc.inflight[key]; ok {
		flight.waiters++
		uc.mu.Unlock()
		return uc.waitForFlight(ctx, key, flight)
	}

	flightCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	flight := &uploadInflight{
		done:    make(chan struct{}),
		cancel:  cancel,
		waiters: 1,
	}
	uc.inflight[key] = flight
	uc.mu.Unlock()

	var cleanup func()
	if len(takeCleanup) > 0 && takeCleanup[0] != nil {
		cleanup = takeCleanup[0]()
	}

	go func() {
		defer cancel()
		if cleanup != nil {
			defer cleanup()
		}
		media, err := upload(flightCtx)
		doneAt := uc.now()
		uc.mu.Lock()
		if uc.inflight[key] == flight {
			delete(uc.inflight, key)
		}
		if err == nil && strings.TrimSpace(media.URL) != "" {
			uc.storeLocked(key, media, doneAt)
		}
		flight.media = media
		flight.err = err
		close(flight.done)
		uc.mu.Unlock()
	}()

	return uc.waitForFlight(ctx, key, flight)
}

func (uc *UploadCache) waitForFlight(ctx context.Context, key uploadCacheKey, flight *uploadInflight) (UploadedMedia, error) {
	select {
	case <-flight.done:
		return flight.media, flight.err
	case <-ctx.Done():
		uc.mu.Lock()
		flight.waiters--
		shouldCancel := flight.waiters == 0
		if shouldCancel && uc.inflight[key] == flight {
			// Evict immediately so a fresh caller arriving during abort/teardown
			// starts a new flight instead of inheriting this canceled one.
			delete(uc.inflight, key)
		}
		uc.mu.Unlock()
		if shouldCancel {
			flight.cancel()
		}
		return UploadedMedia{}, ctx.Err()
	}
}

func (uc *UploadCache) storeLocked(key uploadCacheKey, media UploadedMedia, now time.Time) {
	expiresAt := now.Add(uc.maxTTL)
	if !media.ExpiresAt.IsZero() {
		buffered := media.ExpiresAt.Add(-uploadCacheExpiryBuffer)
		if buffered.Before(expiresAt) {
			expiresAt = buffered
		}
	}
	if !expiresAt.After(now) {
		return
	}
	if len(uc.entries) >= uc.maxEntries {
		for k, e := range uc.entries {
			if !now.Before(e.expiresAt) {
				delete(uc.entries, k)
			}
		}
	}
	if len(uc.entries) >= uc.maxEntries {
		var oldestKey uploadCacheKey
		var oldestTime time.Time
		first := true
		for k, e := range uc.entries {
			if first || e.lastUsed.Before(oldestTime) {
				oldestKey = k
				oldestTime = e.lastUsed
				first = false
			}
		}
		if !first {
			delete(uc.entries, oldestKey)
		}
	}
	uc.entries[key] = uploadCacheEntry{
		media:     media,
		expiresAt: expiresAt,
		lastUsed:  now,
	}
}
