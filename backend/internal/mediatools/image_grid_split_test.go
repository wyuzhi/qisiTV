package mediatools

import (
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func writeQuadrantPNG(t *testing.T, path string, width, height int) {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	colors := [4]color.NRGBA{
		{R: 220, G: 30, B: 30, A: 255},  // top-left (cell 1)
		{R: 30, G: 200, B: 40, A: 255},  // top-right (cell 2)
		{R: 30, G: 60, B: 220, A: 255},  // bottom-left (cell 3)
		{R: 230, G: 210, B: 40, A: 255}, // bottom-right (cell 4)
	}
	halfW, halfH := width/2, height/2
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			idx := 0
			if x >= halfW {
				idx++
			}
			if y >= halfH {
				idx += 2
			}
			img.SetNRGBA(x, y, colors[idx])
		}
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create test png: %v", err)
	}
	defer f.Close()
	if err := png.Encode(f, img); err != nil {
		t.Fatalf("encode test png: %v", err)
	}
}

func TestSplitImageGrid2x2AndSubsetAndTrim(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "grid.png")
	writeQuadrantPNG(t, src, 400, 300)

	// Full 2x2 split
	fullDir := filepath.Join(dir, "full")
	if err := os.MkdirAll(fullDir, 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := SplitImageGrid(context.Background(), src, fullDir, ImageGridSplitOptions{Rows: 2, Columns: 2})
	if err != nil {
		t.Fatalf("SplitImageGrid full: %v", err)
	}
	if res.SourceWidth != 400 || res.SourceHeight != 300 || len(res.Cells) != 4 {
		t.Fatalf("unexpected full result: %+v", res)
	}
	wantRGB := [][3]uint8{{220, 30, 30}, {30, 200, 40}, {30, 60, 220}, {230, 210, 40}}
	for i, cell := range res.Cells {
		if cell.Index != i+1 || cell.Width != 200 || cell.Height != 150 {
			t.Fatalf("cell %d unexpected geometry: %+v", i, cell)
		}
		f, err := os.Open(cell.Path)
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := png.Decode(f)
		_ = f.Close()
		if err != nil {
			t.Fatal(err)
		}
		r, g, b, _ := decoded.At(50, 50).RGBA()
		if uint8(r>>8) != wantRGB[i][0] || uint8(g>>8) != wantRGB[i][1] || uint8(b>>8) != wantRGB[i][2] {
			t.Fatalf("cell %d color mismatch: got (%d,%d,%d), want %v", i+1, r>>8, g>>8, b>>8, wantRGB[i])
		}
	}

	// Subset with deduplication and border trim
	subDir := filepath.Join(dir, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sub, err := SplitImageGrid(context.Background(), src, subDir, ImageGridSplitOptions{
		Rows:         2,
		Columns:      2,
		Cells:        []int{4, 1, 4},
		TrimBorderPx: 10,
	})
	if err != nil {
		t.Fatalf("SplitImageGrid subset: %v", err)
	}
	if len(sub.Cells) != 2 || sub.Cells[0].Index != 4 || sub.Cells[1].Index != 1 {
		t.Fatalf("expected deduplicated [4,1], got %+v", sub.Cells)
	}
	if sub.Cells[0].Width != 180 || sub.Cells[0].Height != 130 {
		t.Fatalf("expected trimmed 180x130, got %dx%d", sub.Cells[0].Width, sub.Cells[0].Height)
	}
}

func TestSplitImageGridJPEGAndValidation(t *testing.T) {
	dir := t.TempDir()
	jpgPath := filepath.Join(dir, "grid.jpg")
	img := image.NewRGBA(image.Rect(0, 0, 300, 200))
	f, err := os.Create(jpgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(f, img, &jpeg.Options{Quality: 90}); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	outDir := filepath.Join(dir, "out")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := SplitImageGrid(context.Background(), jpgPath, outDir, ImageGridSplitOptions{Rows: 1, Columns: 3})
	if err != nil {
		t.Fatalf("SplitImageGrid jpeg 1x3: %v", err)
	}
	if len(res.Cells) != 3 || res.Cells[0].Width != 100 || res.Cells[2].Width != 100 {
		t.Fatalf("unexpected 1x3 split: %+v", res.Cells)
	}

	if _, err := SplitImageGrid(context.Background(), jpgPath, outDir, ImageGridSplitOptions{Rows: 1, Columns: 1}); err == nil {
		t.Fatal("expected error for 1x1 grid")
	}
	if _, err := SplitImageGrid(context.Background(), jpgPath, outDir, ImageGridSplitOptions{Rows: 6, Columns: 2}); err == nil {
		t.Fatal("expected error for rows > 5")
	}
	if _, err := SplitImageGrid(context.Background(), jpgPath, outDir, ImageGridSplitOptions{Rows: 2, Columns: 2, Cells: []int{5}}); err == nil {
		t.Fatal("expected error for out-of-range cell index")
	}
	if _, err := SplitImageGrid(context.Background(), jpgPath, outDir, ImageGridSplitOptions{Rows: 2, Columns: 2, TrimBorderPx: 40}); err == nil {
		t.Fatal("expected error for trimBorderPx > 32")
	}

	// Non-divisible 100x100 split 3x3 tiles cleanly into 33/33/34 with no gap
	oddPath := filepath.Join(dir, "odd.png")
	writeQuadrantPNG(t, oddPath, 100, 100)
	oddRes, err := SplitImageGrid(context.Background(), oddPath, outDir, ImageGridSplitOptions{Rows: 3, Columns: 3})
	if err != nil {
		t.Fatalf("SplitImageGrid 100x100 3x3: %v", err)
	}
	if oddRes.Cells[0].Width != 33 || oddRes.Cells[1].Width != 33 || oddRes.Cells[2].Width != 34 {
		t.Fatalf("expected widths 33/33/34, got %d/%d/%d", oddRes.Cells[0].Width, oddRes.Cells[1].Width, oddRes.Cells[2].Width)
	}

	// Trim border exceeding cell half-size is rejected
	tinyPath := filepath.Join(dir, "tiny.png")
	writeQuadrantPNG(t, tinyPath, 40, 40)
	if _, err := SplitImageGrid(context.Background(), tinyPath, outDir, ImageGridSplitOptions{Rows: 2, Columns: 2, TrimBorderPx: 10}); err == nil {
		t.Fatal("expected error when trimBorderPx*2 >= cell size")
	}

	// Corrupt image file returns ErrInvalidMedia
	corruptPath := filepath.Join(dir, "corrupt.png")
	if err := os.WriteFile(corruptPath, []byte("not-an-image"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := SplitImageGrid(context.Background(), corruptPath, outDir, ImageGridSplitOptions{Rows: 2, Columns: 2}); err == nil {
		t.Fatal("expected error for corrupt image")
	}
}
