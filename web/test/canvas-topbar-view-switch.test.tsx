import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { CanvasTopBar } from "@/pages/canvas/canvas-project-top-bar";

test("CanvasTopBar keeps sync status slot for errors/cloud sync without redundant view switches or menus", () => {
    const noop = () => {};
    const idleHtml = renderToStaticMarkup(
        <MemoryRouter>
            <CanvasTopBar
                syncStatus={null}
                versionsOpen={false} onToggleVersions={noop}
                title="未命名工作区" titleDraft="未命名工作区" isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
                onEnterFocusMode={noop}
            />
        </MemoryRouter>,
    );
    expect(idleHtml).toContain('<span class="canvas-topbar-sync-status"></span>');
    expect(idleHtml).not.toContain("已保存在本地");

    const errorHtml = renderToStaticMarkup(
        <MemoryRouter>
            <CanvasTopBar
                syncStatus={<button>保存失败</button>}
                versionsOpen={false} onToggleVersions={noop}
                title="未命名工作区" titleDraft="未命名工作区" isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
                onEnterFocusMode={noop}
            />
        </MemoryRouter>,
    );

    expect(errorHtml).not.toContain('aria-label="工作流"');
    expect(errorHtml).not.toContain('aria-label="故事板"');
    expect(errorHtml).toContain("保存失败");
    expect(errorHtml).not.toContain('aria-label="切换项目"');
    expect(errorHtml).not.toContain('aria-label="打开画布菜单"');
    expect(errorHtml).not.toContain('aria-label="打开项目菜单"');
    expect(errorHtml).not.toContain('aria-label="切换画布"');
});

test("CanvasTopBar uses Antigravity-style inline-editable title trigger without dropdown menu and keeps hover-reveal actions", () => {
    const noop = () => {};
    const longCanvasTitle = "v241首帧渲染验收长标题测试";
    const longHtml = renderToStaticMarkup(
        <MemoryRouter>
            <CanvasTopBar
                syncStatus={null}
                versionsOpen={false} onToggleVersions={noop}
                title={longCanvasTitle} titleDraft={longCanvasTitle} isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
                onOpenTimeline={noop} timelineOpen
                onOpenWorkflows={noop}
                onToggleAssistant={noop} assistantOpen
                onEnterFocusMode={noop}
            />
        </MemoryRouter>,
    );

    const toolbarActions = [...longHtml.matchAll(/<button[^>]*aria-label="(时间线|工作流|Agent)" aria-pressed="(true|false)"[^>]*>/g)]
        .map(([, label, pressed]) => [label, pressed]);
    expect(toolbarActions).toEqual([
        ["时间线", "true"], ["工作流", "false"], ["Agent", "true"],
        ["时间线", "true"], ["工作流", "false"], ["Agent", "true"],
    ]);
    expect(longHtml).toContain('aria-keyshortcuts="Control+J Meta+J"');
    expect(longHtml).not.toContain('aria-label="切换项目"');
    expect(longHtml).not.toContain('aria-label="打开画布菜单"');
    expect(longHtml).not.toContain('aria-label="打开项目菜单"');
    expect(longHtml).not.toContain('aria-label="切换画布"');

    const titleTriggerMatch = longHtml.match(/<button[^>]*class="canvas-topbar-title-trigger[^"]*"[^>]*>[\s\S]*?<\/button>/);
    expect(titleTriggerMatch).not.toBeNull();
    const titleTrigger = titleTriggerMatch![0];
    expect(titleTrigger).toContain(`title="${longCanvasTitle}（点击修改标题）"`);
    expect(titleTrigger).toContain("max-w-[220px]");
    expect(titleTrigger).toContain(`class="min-w-0 truncate">${longCanvasTitle}</span>`);

    const readonlyHtml = renderToStaticMarkup(
        <MemoryRouter>
            <CanvasTopBar
                syncStatus={null}
                versionsOpen={false} onToggleVersions={noop}
                title="只读示例项目" titleDraft="只读示例项目" isTitleEditing={false} onTitleDraftChange={noop} onStartTitleEditing={noop} onFinishTitleEditing={noop} onCancelTitleEditing={noop}
                onEnterFocusMode={noop}
                readOnly
            />
        </MemoryRouter>,
    );
    expect(readonlyHtml).not.toContain("canvas-topbar-title-trigger");
    expect(readonlyHtml).toContain("只读示例项目");
});

test("CanvasTopBar renders lightweight project breadcrumb switcher only when canvas belongs to a project group", () => {
    const noop = () => {};
    const groupedHtml = renderToStaticMarkup(
        <MemoryRouter>
            <CanvasTopBar
                syncStatus={null}
                versionsOpen={false}
                onToggleVersions={noop}
                title="第 03 集 · 宴会摊牌"
                titleDraft="第 03 集 · 宴会摊牌"
                isTitleEditing={false}
                onTitleDraftChange={noop}
                onStartTitleEditing={noop}
                onFinishTitleEditing={noop}
                onCancelTitleEditing={noop}
                onEnterFocusMode={noop}
                projectGroup={{
                    folderId: "f-drama",
                    folderName: "豪门逆袭短剧",
                    currentCanvasId: "ep-3",
                    sortMode: "name",
                    canvases: [
                        { id: "ep-1", title: "第 01 集 · 雨夜退婚" },
                        { id: "ep-3", title: "第 03 集 · 宴会摊牌" },
                    ],
                    onSelectCanvas: noop,
                    onCreateCanvas: noop,
                    onChangeSortMode: noop,
                }}
            />
        </MemoryRouter>,
    );

    expect(groupedHtml).toContain('data-has-project-group="true"');
    expect(groupedHtml).toContain('aria-label="项目「豪门逆袭短剧」内快速切换画布"');
    expect(groupedHtml).toContain("豪门逆袭短剧");
    expect(groupedHtml).toContain("第 03 集 · 宴会摊牌");
});
