package asset

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"testing"

	"infinite-canvas/backend/internal/mediatools"
)

func makeTestGridPNGBytes(t *testing.T, width, height int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x % 256), G: uint8(y % 256), B: 120, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestServiceSplitImageGridLifecycleAndIdempotency(t *testing.T) {
	svc, _, _ := newTestDomain(t)
	raw := makeTestGridPNGBytes(t, 240, 160)
	source, _, err := svc.Store("owner", "image", "sheet.png", "image/png", int64(len(raw)), 240, 160, 0, bytes.NewReader(raw), nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := svc.SplitImageGrid(context.Background(), "intruder", source.ID, mediatools.ImageGridSplitOptions{Rows: 2, Columns: 2}, ""); err == nil {
		t.Fatal("foreign user must not split image grid")
	}

	res, err := svc.SplitImageGrid(context.Background(), "owner", source.ID, mediatools.ImageGridSplitOptions{
		Rows:         2,
		Columns:      2,
		Cells:        []int{1, 3},
		TrimBorderPx: 4,
	}, "idem-grid-1")
	if err != nil {
		t.Fatalf("SplitImageGrid: %v", err)
	}
	if len(res.Cells) != 2 {
		t.Fatalf("expected 2 cells, got %d", len(res.Cells))
	}
	if res.Cells[0].Index != 1 || res.Cells[0].Resource.Kind != "image" || res.Cells[0].Resource.Width != 112 || res.Cells[0].Resource.Height != 72 {
		t.Fatalf("unexpected cell 1 resource: %+v", res.Cells[0])
	}
	if res.Cells[1].Index != 3 || res.Cells[1].Row != 1 || res.Cells[1].Column != 0 {
		t.Fatalf("unexpected cell 3 metadata: %+v", res.Cells[1])
	}

	retry, err := svc.SplitImageGrid(context.Background(), "owner", source.ID, mediatools.ImageGridSplitOptions{
		Rows:         2,
		Columns:      2,
		Cells:        []int{1, 3},
		TrimBorderPx: 4,
	}, "idem-grid-1")
	if err != nil || retry.Cells[0].Resource.ID != res.Cells[0].Resource.ID || retry.Cells[1].Resource.ID != res.Cells[1].Resource.ID {
		t.Fatalf("idempotency broken: %+v vs %+v (%v)", retry, res, err)
	}

	// Same idempotencyKey with different split options produces distinct resources
	diffOpts, err := svc.SplitImageGrid(context.Background(), "owner", source.ID, mediatools.ImageGridSplitOptions{
		Rows:    2,
		Columns: 2,
		Cells:   []int{2},
	}, "idem-grid-1")
	if err != nil || len(diffOpts.Cells) != 1 || diffOpts.Cells[0].Resource.ID == res.Cells[0].Resource.ID {
		t.Fatalf("expected distinct resource for different split options, got %+v (%v)", diffOpts, err)
	}

	// Reject non-image resource
	videoBytes := makeVideoFixtureBytes(t, false, "0.5")
	videoRes, _, err := svc.Store("owner", "video", "clip.mp4", "video/mp4", int64(len(videoBytes)), 80, 60, 0, bytes.NewReader(videoBytes), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SplitImageGrid(context.Background(), "owner", videoRes.ID, mediatools.ImageGridSplitOptions{Rows: 2, Columns: 2}, ""); err == nil {
		t.Fatal("video resource must be rejected by SplitImageGrid")
	}
}
