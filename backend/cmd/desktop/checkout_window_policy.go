package main

import (
	"errors"
	"net"
	"net/url"
	"strings"

	"infinite-canvas/backend/internal/channelurl"
)

const checkoutWindowHelperFlag = "--checkout-window-helper"

var errInAppCheckoutUnsupported = errors.New("当前平台暂不支持应用内支付窗口")

func isSafeLocalCheckoutHost(host string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(host))
	switch trimmed {
	case "localhost", "127.0.0.1", "::1", "enterprise.localhost":
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

// isAllowedCheckoutNavigationURL permits HTTPS payment gateway flows (plus
// about:blank for transient navigation clears and the configured local preview
// origin over HTTP when returnOrigin itself is a safe test/preview origin).
// Empty strings, local files, scripts, userinfo URLs, and custom protocols are blocked.
func isAllowedCheckoutNavigationURL(raw, returnOrigin string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if strings.EqualFold(trimmed, "about:blank") {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme == "https" {
		return true
	}
	if scheme == "http" {
		originURL, originErr := url.Parse(strings.TrimSpace(returnOrigin))
		if originErr != nil || !strings.EqualFold(originURL.Scheme, "http") || originURL.Host == "" || originURL.User != nil {
			return false
		}
		if !isSafeLocalCheckoutHost(originURL.Hostname()) {
			return false
		}
		return strings.EqualFold(parsed.Host, originURL.Host)
	}
	return false
}

// isAllowedCheckoutPopupURL restricts window.open / target=_blank targets so
// empty or about:blank popups never overwrite the active checkout page.
func isAllowedCheckoutPopupURL(raw, returnOrigin string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "about:blank") {
		return false
	}
	return isAllowedCheckoutNavigationURL(trimmed, returnOrigin)
}

// isCheckoutReturnURL matches the post-payment redirect back to the connected
// service's /console/topup page so the in-app checkout window can close cleanly.
// Official BeefTV origins (beeftv.cn and legacy beeftv.app) match either official
// HTTPS origin because third-party card checkouts may return to either domain.
func isCheckoutReturnURL(rawURL, returnOrigin string) bool {
	originTrimmed := strings.TrimSpace(returnOrigin)
	originURL, err := url.Parse(originTrimmed)
	if err != nil || originURL.Scheme == "" || originURL.Host == "" {
		return false
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.User != nil {
		return false
	}
	cleanPath := strings.TrimRight(parsed.EscapedPath(), "/")
	if cleanPath != "/console/topup" {
		return false
	}
	if _, officialReturn := channelurl.CanonicalBeefTVOrigin(originTrimmed); officialReturn {
		if !strings.EqualFold(parsed.Scheme, "https") {
			return false
		}
		if port := parsed.Port(); port != "" && port != "443" {
			return false
		}
		_, officialParsed := channelurl.CanonicalBeefTVOrigin("https://" + parsed.Hostname())
		return officialParsed
	}
	return strings.EqualFold(parsed.Scheme, originURL.Scheme) && strings.EqualFold(parsed.Host, originURL.Host)
}
