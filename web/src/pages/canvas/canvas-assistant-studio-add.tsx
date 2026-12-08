import { Dropdown, type MenuProps } from "antd";
import { ChevronLeft, ChevronRight, FolderUp, ImagePlus, Images, Plus, Sparkles, Upload } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { anchorLaunchpadMenu, launchpadMenuAnchorProps, launchpadMenuFade, launchpadMenuStart } from "./canvas-assistant-launchpad-menu";
import "./canvas-assistant-studio-add.css";

type Props = {
    launchpad: boolean;
    stackSkills?: boolean;
    disabled: boolean;
    filesDisabled: boolean;
    onFiles?: () => void;
    onFolder?: () => void;
    onLibrary?: () => void;
    onSkills?: () => void;
    renderSkills?: (close: () => void) => ReactNode;
    onCanvas?: () => void;
};

export function CanvasAssistantStudioAdd({ launchpad, stackSkills, disabled, filesDisabled, onFiles, onFolder, onLibrary, onSkills, renderSkills, onCanvas }: Props) {
    const [pane, setPane] = useState<"add" | "skills" | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const menuFocusFrame = useRef(0);
    const open = pane !== null && !disabled;
    const focusAddMenu = useCallback((node: HTMLDivElement | null) => {
        cancelAnimationFrame(menuFocusFrame.current);
        if (!node || pane !== "add" || disabled) return;
        menuFocusFrame.current = requestAnimationFrame(() => {
            node.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus({ preventScroll: true });
        });
    }, [pane, disabled]);
    const close = () => {
        setPane(null);
        triggerRef.current?.focus({ preventScroll: true });
    };
    const items: MenuProps["items"] = [];
    const actions: Record<string, () => void> = {};
    if (onFiles) {
        items.push({ key: "files", label: "文件和素材", icon: <Upload size={16} />, disabled: filesDisabled });
        actions.files = onFiles;
    }
    if (onFolder) {
        items.push({ key: "folder", label: "文件夹", icon: <FolderUp size={16} />, disabled: filesDisabled });
        actions.folder = onFolder;
    }
    if (onLibrary) {
        items.push({ key: "library", label: "资产库", icon: <Images size={16} /> });
        actions.library = onLibrary;
    }
    if (onCanvas) {
        items.push({ key: "canvas", label: "引用画布素材", icon: <ImagePlus size={16} /> });
        actions.canvas = onCanvas;
    }
    if (onSkills && renderSkills) {
        items.push({ type: "divider" }, { key: "skills", label: <span className="canvas-assistant-add-skill-label">技能<ChevronRight size={14} aria-hidden="true" /></span>, icon: <Sparkles size={16} /> });
    }
    if (!items.length) return null;
    items.unshift({ type: "group", label: <span className="canvas-assistant-studio-add-title">添加</span>, children: [] });

    const menu = (
        <Dropdown open={open} classNames={{ item: "canvas-assistant-studio-add-row" }} onOpenChange={(next, info) => {
            if (info.source === "trigger") setPane(next && !disabled ? "add" : null);
        }} trigger={["click"]} placement={launchpad ? "bottomLeft" : "topLeft"}
        {...(launchpad ? launchpadMenuAnchorProps : undefined)}
        styles={launchpad ? { root: launchpadMenuStart } : undefined}
        transitionName={launchpad ? launchpadMenuFade : undefined}
        popupRender={(menu) => (
            <div className="canvas-assistant-studio-add-popover" data-launchpad={launchpad ? "true" : undefined} data-stack-skills={stackSkills ? "true" : undefined} data-pane={pane ?? undefined} onKeyDownCapture={event => {
                if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                close();
            }}>
                <div ref={focusAddMenu} className="canvas-assistant-studio-add-popup">
                    {menu}
                </div>
                {pane === "skills" && renderSkills ? <div className="canvas-assistant-studio-skill-popup" onKeyDown={event => {
                    // Dropdown's global Tab handler otherwise sends focus back to the trigger.
                    if (event.key === "Tab") event.stopPropagation();
                }}>
                    <button type="button" className="canvas-assistant-studio-skill-back" onClick={() => setPane("add")}><ChevronLeft size={15} aria-hidden="true" />添加素材</button>
                    {renderSkills(close)}
                </div> : null}
            </div>
        )} menu={{
            items,
            selectedKeys: pane === "skills" ? ["skills"] : [],
            onClick: ({ key }) => {
                if (key === "skills") {
                    setPane("skills");
                    onSkills?.();
                    return;
                }
                setPane(null);
                actions[key]?.();
            },
        }}>
            <button ref={triggerRef} type="button" className="canvas-assistant-studio-add" aria-haspopup="menu" aria-expanded={open} aria-label="添加素材或技能" disabled={disabled}>
                <Plus size={16} aria-hidden="true" />
            </button>
        </Dropdown>
    );
    return anchorLaunchpadMenu(launchpad, menu);
}
