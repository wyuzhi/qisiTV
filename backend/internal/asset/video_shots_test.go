package asset

import (
	"bytes"
	"context"
	"testing"

	"qisitv/backend/internal/mediatools"
)

func TestServiceSplitVideoShotsLifecycleAndIdempotency(t *testing.T) {
	if bin, err := mediatools.ResolveFFmpeg(); err != nil || !mediatools.SupportsH264Encode(bin) {
		t.Skip("ffmpeg with H.264 encoder unavailable")
	}
	svc, _, _ := newTestDomain(t)
	videoBytes := makeVideoFixtureBytes(t, true, "0.8")
	source, _, err := svc.Store("owner", "video", "demo.mp4", "video/mp4", int64(len(videoBytes)), 80, 60, 800, bytes.NewReader(videoBytes), nil)
	if err != nil {
		t.Fatal(err)
	}

	// Foreign owner must be rejected
	if _, err := svc.SplitVideoShots(context.Background(), "intruder", source.ID, mediatools.VideoShotSplitOptions{
		CutsMs:           []int64{400},
		CreateVideoClips: true,
		CreateKeyframes:  true,
	}, ""); err == nil {
		t.Fatal("foreign user must not split video shots")
	}

	opts := mediatools.VideoShotSplitOptions{
		CutsMs:           []int64{400},
		CreateVideoClips: true,
		CreateKeyframes:  true,
	}
	res, err := svc.SplitVideoShots(context.Background(), "owner", source.ID, opts, "idem-shots-1")
	if err != nil {
		t.Fatalf("SplitVideoShots: %v", err)
	}
	if res.DetectionMode != "explicit_cuts" || len(res.Shots) != 2 {
		t.Fatalf("expected 2 explicit shots, got %+v", res)
	}
	for i, shot := range res.Shots {
		if shot.Video == nil || shot.Video.Kind != "video" || shot.Video.ID == "" {
			t.Fatalf("shot %d missing persisted video resource: %+v", i+1, shot)
		}
		if shot.Keyframe == nil || shot.Keyframe.Kind != "image" || shot.Keyframe.ID == "" {
			t.Fatalf("shot %d missing persisted keyframe resource: %+v", i+1, shot)
		}
	}

	// Idempotent replay must return identical resource IDs
	replay, err := svc.SplitVideoShots(context.Background(), "owner", source.ID, opts, "idem-shots-1")
	if err != nil {
		t.Fatalf("SplitVideoShots replay: %v", err)
	}
	if replay.Shots[0].Video.ID != res.Shots[0].Video.ID || replay.Shots[1].Keyframe.ID != res.Shots[1].Keyframe.ID {
		t.Fatalf("idempotency broken: %+v vs %+v", replay.Shots, res.Shots)
	}

	// Reject non-video resource
	imgBytes := makeTestGridPNGBytes(t, 80, 60)
	imgRes, _, err := svc.Store("owner", "image", "pic.png", "image/png", int64(len(imgBytes)), 80, 60, 0, bytes.NewReader(imgBytes), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SplitVideoShots(context.Background(), "owner", imgRes.ID, opts, ""); err == nil {
		t.Fatal("image resource must be rejected by SplitVideoShots")
	}
}
