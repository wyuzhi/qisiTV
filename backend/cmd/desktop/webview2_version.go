package main

import (
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
)

const (
	minSupportedWebView2Major   = 111
	webView2EvergreenOfflineURL = "https://go.microsoft.com/fwlink/?linkid=2124701"
)

var errOutdatedWebView2UpgradeRequested = errors.New("用户选择先升级 WebView2 运行时")

func parseWebView2MajorVersion(version string) (int, bool) {
	trimmed := strings.TrimSpace(version)
	if trimmed == "" {
		return 0, false
	}
	fields := strings.Fields(trimmed)
	if len(fields) == 0 {
		return 0, false
	}
	parts := strings.Split(fields[0], ".")
	if len(parts) == 0 || len(parts) > 4 {
		return 0, false
	}
	major := 0
	for i, part := range parts {
		if part == "" {
			return 0, false
		}
		for j := 0; j < len(part); j++ {
			if part[j] < '0' || part[j] > '9' {
				return 0, false
			}
		}
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return 0, false
		}
		if i == 0 {
			major = n
		}
	}
	if major <= 0 {
		return 0, false
	}
	return major, true
}

func isWebView2VersionOutdated(version string) bool {
	major, ok := parseWebView2MajorVersion(version)
	return ok && major < minSupportedWebView2Major
}

func outdatedWebView2PromptMessage(version string) string {
	ver := strings.TrimSpace(version)
	if ver == "" {
		ver = "未知版本"
	}
	return fmt.Sprintf(
		"检测到当前系统的 Microsoft Edge WebView2 运行时版本过低（当前：%s，建议 %d 及以上版本）。\r\n\r\n"+
			"过旧的运行环境可能导致画布显示异常或部分交互不可用。\r\n\r\n"+
			"是否立即前往微软官方下载最新 WebView2 安装包？\r\n"+
			"点击「是」将打开官方下载页并退出当前窗口（安装完成后重新启动 BeefTV）；点击「否」可继续启动。",
		ver,
		minSupportedWebView2Major,
	)
}

func outdatedWebView2DownloadFailedMessage() string {
	return fmt.Sprintf(
		"未能自动打开浏览器，请手动访问以下微软官方地址下载并安装 WebView2 运行时：\r\n\r\n%s\r\n\r\nBeefTV 将尝试继续启动。",
		webView2EvergreenOfflineURL,
	)
}

func handleOutdatedWebView2Version(
	version string,
	suppressDialog bool,
	confirmUpgrade func(message string) bool,
	openDownload func(url string) error,
	notifyOpenFailed func(message string),
) error {
	if !isWebView2VersionOutdated(version) {
		return nil
	}
	log.Printf("检测到旧版 Microsoft Edge WebView2 运行时（当前 %s，最低建议 %d）", strings.TrimSpace(version), minSupportedWebView2Major)
	if suppressDialog {
		return nil
	}
	if confirmUpgrade == nil || !confirmUpgrade(outdatedWebView2PromptMessage(version)) {
		return nil
	}
	if openDownload != nil {
		if err := openDownload(webView2EvergreenOfflineURL); err != nil {
			log.Printf("打开微软官方 WebView2 下载页失败: %v", err)
			if notifyOpenFailed != nil {
				notifyOpenFailed(outdatedWebView2DownloadFailedMessage())
			}
			return nil
		}
	}
	log.Printf("已打开微软官方 WebView2 下载页，退出当前窗口以便安装完成后重启")
	return errOutdatedWebView2UpgradeRequested
}
