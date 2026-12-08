//go:build windows

package main

import (
	"errors"
	"os"
	"strings"
	"unsafe"

	"github.com/wailsapp/go-webview2/webviewloader"
	"github.com/wailsapp/wails/v2/pkg/options"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	webView2Shell32       = windows.NewLazySystemDLL("shell32.dll")
	webView2ShellExecuteW = webView2Shell32.NewProc("ShellExecuteW")
)

const (
	mbYesNoWarningForegroundBox = 0x00000004 | 0x00000030 | 0x00010000 // MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND
	winIDYes                    = 6
	winSWShowNormal             = 1
	webView2EvergreenClientGUID = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
)

func checkStartupWebView2Version(opts *options.App) error {
	browserPath := ""
	if opts != nil && opts.Windows != nil {
		browserPath = strings.TrimSpace(opts.Windows.WebviewBrowserPath)
	}
	return handleOutdatedWebView2Version(
		detectInstalledWebView2Version(browserPath),
		strings.TrimSpace(os.Getenv("BEEFTV_NO_ERROR_DIALOG")) == "1",
		confirmOutdatedWebView2Upgrade,
		openWebView2DownloadURL,
		notifyWebView2DownloadFailed,
	)
}

func detectInstalledWebView2Version(browserPath string) string {
	if ver, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(browserPath); err == nil {
		if _, ok := parseWebView2MajorVersion(ver); ok {
			return strings.TrimSpace(ver)
		}
	}
	if browserPath != "" {
		return ""
	}
	return readInstalledWebView2VersionFromRegistry()
}

func readInstalledWebView2VersionFromRegistry() string {
	candidates := []struct {
		root   registry.Key
		subKey string
		access uint32
	}{
		{
			root:   registry.LOCAL_MACHINE,
			subKey: `SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\` + webView2EvergreenClientGUID,
			access: registry.READ,
		},
		{
			root:   registry.LOCAL_MACHINE,
			subKey: `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2EvergreenClientGUID,
			access: registry.READ | registry.WOW64_32KEY,
		},
		{
			root:   registry.LOCAL_MACHINE,
			subKey: `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2EvergreenClientGUID,
			access: registry.READ | registry.WOW64_64KEY,
		},
		{
			root:   registry.CURRENT_USER,
			subKey: `Software\Microsoft\EdgeUpdate\Clients\` + webView2EvergreenClientGUID,
			access: registry.READ,
		},
	}
	for _, candidate := range candidates {
		key, err := registry.OpenKey(candidate.root, candidate.subKey, candidate.access)
		if err != nil {
			continue
		}
		pv, _, valErr := key.GetStringValue("pv")
		_ = key.Close()
		if valErr != nil {
			continue
		}
		if _, ok := parseWebView2MajorVersion(pv); ok {
			return strings.TrimSpace(pv)
		}
	}
	return ""
}

func confirmOutdatedWebView2Upgrade(message string) bool {
	title, err1 := windows.UTF16PtrFromString("建议升级 WebView2 运行环境")
	body, err2 := windows.UTF16PtrFromString(message)
	if err1 != nil || err2 != nil {
		return false
	}
	ret, _, _ := showStartupMessageBox.Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), mbYesNoWarningForegroundBox)
	return ret == winIDYes
}

func openWebView2DownloadURL(rawURL string) error {
	verb, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	target, err := windows.UTF16PtrFromString(rawURL)
	if err != nil {
		return err
	}
	ret, _, _ := webView2ShellExecuteW.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(target)), 0, 0, winSWShowNormal)
	if ret <= 32 {
		return errors.New("ShellExecuteW 无法打开系统浏览器")
	}
	return nil
}

func notifyWebView2DownloadFailed(message string) {
	title, err1 := windows.UTF16PtrFromString("无法自动打开下载页")
	body, err2 := windows.UTF16PtrFromString(message)
	if err1 != nil || err2 != nil {
		return
	}
	_, _, _ = showStartupMessageBox.Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), mbWarningForegroundBox)
}
