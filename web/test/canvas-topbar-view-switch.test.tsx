import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CanvasTopBar } from "@/pages/canvas/canvas-project-top-bar";

test("CanvasTopBar keeps sync status visible in compact chrome without redundant view switches or menus", () => {
    const noop = () => {};
    const html = renderToStaticMarkup(<CanvasTopBar
        libtvChrome syncStatus={<button>已保存在本地</button>}
        workspaceView="workflow" onWorkspaceViewChange={noop} versionsOpen={false} onToggleVersions={noop}
        title="未命名工作区" titleDraft="未命名工作区" isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
        canUndo={false} canRedo={false} onCreateCanvas={noop} onDeleteProject={noop} onSave={noop} onForceSave={noop} onImportImage={noop} onImportLibTV={noop} onImportTapNow={noop} onUndo={noop} onRedo={noop}
        mediaPerformanceMode="auto" onMediaPerformanceModeChange={noop} onOpenSearch={noop} onEnterFocusMode={noop}
    />);

    expect(html).not.toContain('aria-label="工作流"');
    expect(html).not.toContain('aria-label="故事板"');
    expect(html).toContain("已保存在本地");
    expect(html).not.toContain('aria-label="切换项目"');
    expect(html).not.toContain('aria-label="打开画布菜单"');
    expect(html).not.toContain('aria-label="切换画布"');
});

test("CanvasTopBar consolidates top-left into sidebar toggle + project menu trigger and keeps hover-reveal actions", () => {
    const noop = () => {};
    const longCanvasTitle = "v241首帧渲染验收长标题测试";
    const longHtml = renderToStaticMarkup(<CanvasTopBar
        syncStatus={<button>已保存在本地</button>}
        workspaceView="workflow" onWorkspaceViewChange={noop} versionsOpen={false} onToggleVersions={noop}
        title={longCanvasTitle} titleDraft={longCanvasTitle} isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
        canUndo={false} canRedo={false} onCreateCanvas={noop}
        projectCanvases={[{ id: "canvas-1", title: longCanvasTitle }]} currentCanvasId="canvas-1"
        onOpenTimeline={noop} timelineOpen
        onOpenWorkflows={noop}
        onToggleAssistant={noop} assistantOpen
        onDeleteProject={noop} onSave={noop} onForceSave={noop} onImportImage={noop} onImportLibTV={noop} onImportTapNow={noop} onUndo={noop} onRedo={noop}
        mediaPerformanceMode="auto" onMediaPerformanceModeChange={noop} onOpenSearch={noop} onEnterFocusMode={noop}
    />);

    const toolbarActions = [...longHtml.matchAll(/<button[^>]*aria-label="(时间线|工作流|Agent)" aria-pressed="(true|false)"[^>]*>/g)]
        .map(([, label, pressed]) => [label, pressed]);
    expect(toolbarActions).toEqual([
        ["时间线", "true"], ["工作流", "false"], ["Agent", "true"],
        ["时间线", "true"], ["工作流", "false"], ["Agent", "true"],
    ]);
    expect(longHtml).toContain('aria-keyshortcuts="Control+J Meta+J"');
    expect(longHtml).not.toContain('aria-label="切换项目"');
    expect(longHtml).not.toContain('aria-label="打开画布菜单"');
    expect(longHtml).not.toContain('aria-label="切换画布"');

    const titleTriggerMatch = longHtml.match(/<button[^>]*aria-label="打开项目菜单"[^>]*>[\s\S]*?<\/button>/);
    expect(titleTriggerMatch).not.toBeNull();
    const titleTrigger = titleTriggerMatch![0];
    expect(titleTrigger).toContain(`title="${longCanvasTitle}"`);
    expect(titleTrigger).toContain("max-w-[220px]");
    expect(titleTrigger).toContain(`class="min-w-0 truncate">${longCanvasTitle}</span>`);

    const multiCanvasHtml = renderToStaticMarkup(<CanvasTopBar
        syncStatus={<button>已保存在本地</button>}
        workspaceView="workflow" onWorkspaceViewChange={noop} versionsOpen={false} onToggleVersions={noop}
        title="短剧主项目" titleDraft="短剧主项目" isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
        canUndo={false} canRedo={false} onCreateCanvas={noop}
        projectCanvases={[{ id: "c1", title: "第 1 集" }, { id: "c2", title: "第 2 集" }]} currentCanvasId="c2"
        onDeleteProject={noop} onSave={noop} onForceSave={noop} onImportImage={noop} onImportLibTV={noop} onImportTapNow={noop} onUndo={noop} onRedo={noop}
        mediaPerformanceMode="auto" onMediaPerformanceModeChange={noop} onOpenSearch={noop} onEnterFocusMode={noop}
    />);
    expect(multiCanvasHtml).toContain('title="短剧主项目 · 第 2 集"');
});
