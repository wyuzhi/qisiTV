package main

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/wailsapp/wails/v2/pkg/options"
)

func TestParseWebView2MajorVersion(t *testing.T) {
	cases := []struct {
		input     string
		wantMajor int
		wantOK    bool
	}{
		{input: "100.0.1185.36", wantMajor: 100, wantOK: true},
		{input: "107.0.1418.62", wantMajor: 107, wantOK: true},
		{input: "110.0.1587.50", wantMajor: 110, wantOK: true},
		{input: "111.0.1661.41", wantMajor: 111, wantOK: true},
		{input: "131.0.2903.112", wantMajor: 131, wantOK: true},
		{input: "100.0.1185.36 beta", wantMajor: 100, wantOK: true},
		{input: "  114.0.1823.51 dev  ", wantMajor: 114, wantOK: true},
		{input: "108", wantMajor: 108, wantOK: true},
		{input: "", wantMajor: 0, wantOK: false},
		{input: "   ", wantMajor: 0, wantOK: false},
		{input: "0.0.0.0", wantMajor: 0, wantOK: false},
		{input: "-1.0.0.0", wantMajor: 0, wantOK: false},
		{input: "v100.0.1185.36", wantMajor: 0, wantOK: false},
		{input: "100.abc.0.0", wantMajor: 0, wantOK: false},
		{input: "100..1185.36", wantMajor: 0, wantOK: false},
		{input: "1.2.3.4.5", wantMajor: 0, wantOK: false},
	}

	for _, tc := range cases {
		major, ok := parseWebView2MajorVersion(tc.input)
		if major != tc.wantMajor || ok != tc.wantOK {
			t.Errorf("parseWebView2MajorVersion(%q) = (%d, %v), want (%d, %v)", tc.input, major, ok, tc.wantMajor, tc.wantOK)
		}
	}
}

func TestIsWebView2VersionOutdated(t *testing.T) {
	cases := []struct {
		version string
		want    bool
	}{
		{version: "86.0.616.0", want: true},
		{version: "100.0.1185.36", want: true},
		{version: "107.0.1418.62", want: true},
		{version: "110.0.1587.50 beta", want: true},
		{version: "111.0.1661.41", want: false},
		{version: "131.0.2903.112", want: false},
		{version: "", want: false},
		{version: "0.0.0.0", want: false},
		{version: "invalid", want: false},
	}
	for _, tc := range cases {
		if got := isWebView2VersionOutdated(tc.version); got != tc.want {
			t.Errorf("isWebView2VersionOutdated(%q) = %v, want %v", tc.version, got, tc.want)
		}
	}
}

func TestOutdatedWebView2PromptMessageContainsVersionAndThreshold(t *testing.T) {
	msg := outdatedWebView2PromptMessage("100.0.1185.36")
	if !strings.Contains(msg, "100.0.1185.36") || !strings.Contains(msg, "111") {
		t.Fatalf("unexpected prompt copy: %q", msg)
	}
}

func TestHandleOutdatedWebView2VersionFlows(t *testing.T) {
	t.Run("supported_version_does_not_prompt", func(t *testing.T) {
		prompted := false
		err := handleOutdatedWebView2Version(
			"111.0.1661.41",
			false,
			func(string) bool { prompted = true; return true },
			func(string) error { t.Fatal("must not open download"); return nil },
			func(string) { t.Fatal("must not notify failed") },
		)
		if err != nil || prompted {
			t.Fatalf("err=%v prompted=%v, want nil/false", err, prompted)
		}
	})

	t.Run("suppressed_dialog_continues_without_prompt", func(t *testing.T) {
		prompted := false
		err := handleOutdatedWebView2Version(
			"100.0.1185.36",
			true,
			func(string) bool { prompted = true; return true },
			func(string) error { t.Fatal("must not open download"); return nil },
			func(string) { t.Fatal("must not notify failed") },
		)
		if err != nil || prompted {
			t.Fatalf("err=%v prompted=%v, want nil/false", err, prompted)
		}
	})

	t.Run("user_declines_upgrade_continues_startup", func(t *testing.T) {
		var promptText string
		opened := false
		err := handleOutdatedWebView2Version(
			"100.0.1185.36",
			false,
			func(msg string) bool { promptText = msg; return false },
			func(string) error { opened = true; return nil },
			func(string) { t.Fatal("must not notify failed") },
		)
		if err != nil || opened || !strings.Contains(promptText, "100.0.1185.36") {
			t.Fatalf("err=%v opened=%v prompt=%q", err, opened, promptText)
		}
	})

	t.Run("user_accepts_upgrade_opens_official_installer_and_requests_clean_exit", func(t *testing.T) {
		var openedURL string
		err := handleOutdatedWebView2Version(
			"100.0.1185.36",
			false,
			func(string) bool { return true },
			func(url string) error { openedURL = url; return nil },
			func(string) { t.Fatal("must not notify failed") },
		)
		if !errors.Is(err, errOutdatedWebView2UpgradeRequested) {
			t.Fatalf("err=%v, want errOutdatedWebView2UpgradeRequested", err)
		}
		if openedURL != webView2EvergreenOfflineURL {
			t.Fatalf("openedURL=%q, want %q", openedURL, webView2EvergreenOfflineURL)
		}
	})

	t.Run("browser_open_failure_shows_manual_url_and_continues_startup", func(t *testing.T) {
		var failedNotice string
		err := handleOutdatedWebView2Version(
			"100.0.1185.36",
			false,
			func(string) bool { return true },
			func(string) error { return errors.New("shell execute failed") },
			func(msg string) { failedNotice = msg },
		)
		if err != nil {
			t.Fatalf("err=%v, want nil so startup can continue", err)
		}
		if !strings.Contains(failedNotice, webView2EvergreenOfflineURL) {
			t.Fatalf("failedNotice=%q must include %q", failedNotice, webView2EvergreenOfflineURL)
		}
	})
}

func TestRunDesktopAppExitsCleanlyWhenUserRequestsWebView2Upgrade(t *testing.T) {
	for _, key := range []string{"TMPDIR", "TEMP", "TMP"} {
		t.Setenv(key, os.Getenv(key))
	}
	prev := prepareStartupWebViewFn
	t.Cleanup(func() { prepareStartupWebViewFn = prev })
	prepareStartupWebViewFn = func(*DesktopApp, *options.App) (func(), error) {
		return func() {}, errOutdatedWebView2UpgradeRequested
	}
	app := newDesktopApp(t.TempDir())
	enteredWails := false
	err := runDesktopApp(app, func(*options.App) error {
		enteredWails = true
		return nil
	})
	if err != nil {
		t.Fatalf("runDesktopApp returned error on upgrade exit: %v", err)
	}
	if enteredWails {
		t.Fatal("runDesktopApp must exit cleanly without launching Wails when user chose to upgrade WebView2")
	}
}
