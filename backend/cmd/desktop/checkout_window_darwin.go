//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework Cocoa -framework WebKit
#include <stdint.h>
#include <stdlib.h>

extern int beeftvOpenCheckoutWindow(const char *urlStr, const char *titleStr, const char *returnOriginStr, uint64_t generation);
extern void beeftvCloseCheckoutWindow(void);
*/
import "C"

import (
	"errors"
	"strings"
	"sync"
	"unsafe"
)

var (
	darwinCheckoutMu        sync.Mutex
	darwinCheckoutGen       uint64
	darwinCheckoutOnFailure func(string)
)

func handleCheckoutWindowHelperCommand(args []string) (bool, error) {
	if len(args) > 0 && args[0] == checkoutWindowHelperFlag {
		return true, errInAppCheckoutUnsupported
	}
	return false, nil
}

func desktopCheckoutWindowHooks() (func(targetURL, title, returnOrigin string, onFailure func(string)) error, func()) {
	return openDesktopCheckoutWindow, closeDesktopCheckoutWindow
}

func openDesktopCheckoutWindow(targetURL, title, returnOrigin string, onFailure func(string)) error {
	trimmedURL := strings.TrimSpace(targetURL)
	trimmedOrigin := strings.TrimSpace(returnOrigin)
	if !isAllowedCheckoutPopupURL(trimmedURL, trimmedOrigin) {
		return errors.New("支付窗口地址无效")
	}
	if strings.TrimSpace(title) == "" {
		title = "账户充值"
	}

	darwinCheckoutMu.Lock()
	darwinCheckoutGen++
	gen := darwinCheckoutGen
	darwinCheckoutOnFailure = onFailure
	darwinCheckoutMu.Unlock()

	cURL := C.CString(trimmedURL)
	cTitle := C.CString(title)
	cOrigin := C.CString(trimmedOrigin)
	defer C.free(unsafe.Pointer(cURL))
	defer C.free(unsafe.Pointer(cTitle))
	defer C.free(unsafe.Pointer(cOrigin))

	if C.beeftvOpenCheckoutWindow(cURL, cTitle, cOrigin, C.uint64_t(gen)) == 0 {
		darwinCheckoutMu.Lock()
		if darwinCheckoutGen == gen {
			darwinCheckoutOnFailure = nil
		}
		darwinCheckoutMu.Unlock()
		return errors.New("无法打开应用内支付窗口")
	}
	return nil
}

func closeDesktopCheckoutWindow() {
	darwinCheckoutMu.Lock()
	darwinCheckoutGen++
	darwinCheckoutOnFailure = nil
	darwinCheckoutMu.Unlock()
	C.beeftvCloseCheckoutWindow()
}

//export beeftvCheckoutURLAllowed
func beeftvCheckoutURLAllowed(rawURL *C.char, returnOrigin *C.char) C.int {
	if rawURL == nil {
		return 0
	}
	origin := ""
	if returnOrigin != nil {
		origin = C.GoString(returnOrigin)
	}
	if isAllowedCheckoutNavigationURL(C.GoString(rawURL), origin) {
		return 1
	}
	return 0
}

//export beeftvCheckoutPopupURLAllowed
func beeftvCheckoutPopupURLAllowed(rawURL *C.char, returnOrigin *C.char) C.int {
	if rawURL == nil {
		return 0
	}
	origin := ""
	if returnOrigin != nil {
		origin = C.GoString(returnOrigin)
	}
	if isAllowedCheckoutPopupURL(C.GoString(rawURL), origin) {
		return 1
	}
	return 0
}

//export beeftvCheckoutURLIsReturn
func beeftvCheckoutURLIsReturn(rawURL *C.char, returnOrigin *C.char) C.int {
	if rawURL == nil || returnOrigin == nil {
		return 0
	}
	if isCheckoutReturnURL(C.GoString(rawURL), C.GoString(returnOrigin)) {
		return 1
	}
	return 0
}

//export beeftvCheckoutWindowFailed
func beeftvCheckoutWindowFailed(generation C.uint64_t, reason *C.char) {
	msg := "应用内支付窗口加载失败，请点击「在系统浏览器中打开」完成付款。"
	if reason != nil {
		if trimmed := strings.TrimSpace(C.GoString(reason)); trimmed != "" {
			msg = trimmed
		}
	}
	darwinCheckoutMu.Lock()
	var fn func(string)
	if uint64(generation) == darwinCheckoutGen {
		fn = darwinCheckoutOnFailure
		darwinCheckoutOnFailure = nil
	}
	darwinCheckoutMu.Unlock()
	if fn != nil {
		go fn(msg)
	}
}
