package bootstrap

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/localmount"
)

func writeBootstrapPNG(t *testing.T, target string, w, h int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{R: 40, G: 110, B: 200, A: 255})
		}
	}
	f, err := os.Create(target)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
}

func TestLocalMountHTTPRoutesLoopbackTicketAndOps(t *testing.T) {
	mediaRoot := t.TempDir()
	videoPayload := bytes.Repeat([]byte("ABCDEF0123456789"), 16384) // 256 KiB
	if err := os.WriteFile(filepath.Join(mediaRoot, "demo.mp4"), videoPayload, 0o644); err != nil {
		t.Fatal(err)
	}
	writeBootstrapPNG(t, filepath.Join(mediaRoot, "stills", "poster.png"), 400, 300)

	tokenConsumed := false
	rt, err := Open(t.Context(), Config{
		Profile:     ProfileDesktop,
		DataDir:     t.TempDir(),
		ListenAddr:  "127.0.0.1:0",
		LaunchToken: "desktop-secret-token",
		AutoMigrate: true,
		ResolveLocalMountDirToken: func(tok string) (string, error) {
			if tok != "one-time-tok" || tokenConsumed {
				return "", os.ErrInvalid
			}
			tokenConsumed = true
			return mediaRoot, nil
		},
	})
	if err != nil {
		t.Fatalf("open desktop runtime: %v", err)
	}
	defer rt.Close(t.Context())

	doAPI := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:51999"
		req.Host = "127.0.0.1"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Desktop-Token", rt.LaunchToken())
		req.Header.Set("X-Beeftv-UI-Bootstrap", rt.UIBootstrapToken())
		rec := httptest.NewRecorder()
		rt.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. Mount directory using single-use dirToken.
	createRec := doAPI(http.MethodPost, "/api/local-mounts", `{"dirToken":"one-time-tok","name":"片场 NAS"}`)
	if createRec.Code != http.StatusOK {
		t.Fatalf("create mount status=%d body=%s", createRec.Code, createRec.Body.String())
	}
	var created struct {
		Code int `json:"code"`
		Data struct {
			Mount localmount.MountView `json:"mount"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	mountID := created.Data.Mount.ID
	if mountID == "" || created.Data.Mount.ItemCount != 2 {
		t.Fatalf("unexpected created mount: %+v", created.Data.Mount)
	}

	// 2. Rename mount.
	renameRec := doAPI(http.MethodPatch, "/api/local-mounts/"+mountID, `{"name":"剪辑素材盘"}`)
	if renameRec.Code != http.StatusOK || !strings.Contains(renameRec.Body.String(), "剪辑素材盘") {
		t.Fatalf("rename status=%d body=%s", renameRec.Code, renameRec.Body.String())
	}

	// 3. List folders & paginated items.
	foldersRec := doAPI(http.MethodGet, "/api/local-mounts/"+mountID+"/folders", "")
	if foldersRec.Code != http.StatusOK || !strings.Contains(foldersRec.Body.String(), "stills") {
		t.Fatalf("folders status=%d body=%s", foldersRec.Code, foldersRec.Body.String())
	}
	itemsRec := doAPI(http.MethodGet, "/api/local-mounts/"+mountID+"/items?page=1&pageSize=10", "")
	if itemsRec.Code != http.StatusOK {
		t.Fatalf("items status=%d body=%s", itemsRec.Code, itemsRec.Body.String())
	}

	videoItemID := localmount.DeterministicItemID("demo.mp4")
	imageItemID := localmount.DeterministicItemID("stills/poster.png")

	// 4. Image preview endpoint returns resized image.
	previewRec := doAPI(http.MethodGet, "/api/local-mounts/"+mountID+"/items/"+imageItemID+"/asset?variant=preview&w=256", "")
	if previewRec.Code != http.StatusOK || !strings.HasPrefix(previewRec.Header().Get("Content-Type"), "image/") {
		t.Fatalf("preview status=%d ct=%q body=%s", previewRec.Code, previewRec.Header().Get("Content-Type"), previewRec.Body.String())
	}

	// 5. Original Range fallback endpoint respects clamped single byte range.
	rangeReq := httptest.NewRequest(http.MethodGet, "/api/local-mounts/"+mountID+"/items/"+videoItemID+"/asset?variant=original", nil)
	rangeReq.RemoteAddr = "127.0.0.1:51998"
	rangeReq.Header.Set("X-Desktop-Token", rt.LaunchToken())
	rangeReq.Header.Set("Range", "bytes=0-15")
	rangeRec := httptest.NewRecorder()
	rt.Handler().ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent || rangeRec.Body.String() != "ABCDEF0123456789" {
		t.Fatalf("clamped range status=%d body=%q", rangeRec.Code, rangeRec.Body.String())
	}

	// 6. Mint loopback media ticket and stream via /media/:ticket/:filename without X-Desktop-Token.
	ticketRec := doAPI(http.MethodPost, "/api/local-mounts/"+mountID+"/items/"+videoItemID+"/media-ticket", "")
	if ticketRec.Code != http.StatusOK {
		t.Fatalf("mint local mount ticket status=%d body=%s", ticketRec.Code, ticketRec.Body.String())
	}
	var ticketResp struct {
		Data struct {
			Ticket string `json:"ticket"`
			Path   string `json:"path"`
		} `json:"data"`
	}
	if err := json.Unmarshal(ticketRec.Body.Bytes(), &ticketResp); err != nil {
		t.Fatal(err)
	}
	streamReq := httptest.NewRequest(http.MethodGet, ticketResp.Data.Path, nil)
	streamReq.RemoteAddr = "127.0.0.1:51997"
	streamReq.Header.Set("Range", "bytes=0-1")
	streamRec := httptest.NewRecorder()
	rt.Handler().ServeHTTP(streamRec, streamReq)
	if streamRec.Code != http.StatusPartialContent || streamRec.Body.String() != "AB" {
		t.Fatalf("loopback ticket stream status=%d body=%q", streamRec.Code, streamRec.Body.String())
	}

	// 7. Agent operations: localmount.list, localmount.items, localmount.materialize.
	opsListRec := doAPI(http.MethodPost, "/api/ops/localmount.list", `{"params":{}}`)
	if opsListRec.Code != http.StatusOK || !strings.Contains(opsListRec.Body.String(), mountID) {
		t.Fatalf("ops localmount.list status=%d body=%s", opsListRec.Code, opsListRec.Body.String())
	}
	opsItemsRec := doAPI(http.MethodPost, "/api/ops/localmount.items", `{"params":{"mountId":"`+mountID+`","kind":"image"}}`)
	if opsItemsRec.Code != http.StatusOK || !strings.Contains(opsItemsRec.Body.String(), "poster.png") {
		t.Fatalf("ops localmount.items status=%d body=%s", opsItemsRec.Code, opsItemsRec.Body.String())
	}
	opsMatRec := doAPI(http.MethodPost, "/api/ops/localmount.materialize", `{"opId":"op-mat-1","params":{"mountId":"`+mountID+`","itemId":"`+imageItemID+`","addToLibrary":true}}`)
	if opsMatRec.Code != http.StatusOK || !strings.Contains(opsMatRec.Body.String(), "resource:") {
		t.Fatalf("ops localmount.materialize status=%d body=%s", opsMatRec.Code, opsMatRec.Body.String())
	}

	// 8. HTTP materialize dedupes with the Resource already created by ops.
	httpMatRec := doAPI(http.MethodPost, "/api/local-mounts/"+mountID+"/items/"+imageItemID+"/materialize", `{}`)
	if httpMatRec.Code != http.StatusOK || !strings.Contains(httpMatRec.Body.String(), `"deduplicated":true`) {
		t.Fatalf("http materialize dedupe status=%d body=%s", httpMatRec.Code, httpMatRec.Body.String())
	}

	// 9. Unmount succeeds cleanly without removing files from mediaRoot.
	delRec := doAPI(http.MethodDelete, "/api/local-mounts/"+mountID, "")
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete mount status=%d body=%s", delRec.Code, delRec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(mediaRoot, "demo.mp4")); err != nil {
		t.Fatalf("unmount must never delete source files: %v", err)
	}
}

func TestLocalMountServerModeFailClosedHTTP(t *testing.T) {
	t.Setenv("CANVAS_LOCAL_MOUNT_ROOTS", "")
	rt, err := Open(t.Context(), Config{
		Profile:     ProfileServer,
		DataDir:     t.TempDir(),
		ListenAddr:  "127.0.0.1:0",
		AutoMigrate: true,
	})
	if err != nil {
		t.Fatalf("open server runtime: %v", err)
	}
	defer rt.Close(t.Context())

	req := httptest.NewRequest(http.MethodPost, "/api/local-mounts", strings.NewReader(`{"path":"`+t.TempDir()+`"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	rt.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "local_mount_disabled") {
		t.Fatalf("server mode without allowlist got status=%d body=%s", rec.Code, rec.Body.String())
	}
}
