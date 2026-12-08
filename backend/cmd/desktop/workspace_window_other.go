//go:build !windows && !(darwin && cgo)

package main

import "errors"

func handleWorkspaceWindowHelperCommand(args []string) (bool, error) {
	if len(args) > 0 && args[0] == workspaceWindowHelperFlag {
		return true, errors.New("当前平台不需要独立窗口辅助进程")
	}
	return false, nil
}

func openPlatformWorkspaceWindow(_ *desktopWorkspaceWindowHost, _ workspaceWindowOpenSpec) error {
	return errors.New("当前系统暂不支持打开独立桌面窗口，请使用左侧项目栏切换项目")
}

func focusPlatformWorkspaceWindow(_ string) bool {
	return false
}

func setPlatformWorkspaceWindowTitle(_, _ string) {}

func setPlatformWorkspaceWindowTheme(_, _ string) {}

func setPlatformMainWindowTheme(_ bool) {}

func closeAllPlatformWorkspaceWindows() {}
