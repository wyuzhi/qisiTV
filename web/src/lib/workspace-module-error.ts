export function isWorkspaceModuleLoadError(error: unknown) {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css|loading chunk [\w.-]+ failed/i.test(message);
}

export const workspaceModuleLoadHint = "页面资源未加载完整。请检查网络后重新加载网页，保留本站数据和项目文件夹即可。";
