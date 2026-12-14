import { Ellipsis } from "lucide-react";
import { useState, type Ref } from "react";
import { Button, Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";

type TurnMenuItem = {
    key: string;
    label: string;
    disabled?: boolean;
    onClick: () => void;
};

export type AssistantTurnMenuItems = TurnMenuItem[];

export function CanvasAssistantTurnMenu({ items, triggerRef }: { items: AssistantTurnMenuItems; triggerRef?: Ref<HTMLButtonElement> }) {
    const [open, setOpen] = useState(false);
    if (!items.length) return null;

    return <MenuTrigger isOpen={open} onOpenChange={setOpen}>
        <Button ref={triggerRef} className="canvas-assistant-icon-btn" aria-label="更多交付操作">
            <Ellipsis size={17} aria-hidden="true" />
        </Button>
        {open ? <Popover className="canvas-assistant-delivery-menu" placement="bottom end" offset={4} containerPadding={8} data-canvas-no-zoom data-canvas-keyboard-scope>
            <Menu aria-label="更多交付操作" onAction={key => {
                setOpen(false);
                items.find(item => item.key === key)?.onClick();
            }}>
                {items.map(item => <MenuItem key={item.key} id={item.key} isDisabled={item.disabled}>{item.label}</MenuItem>)}
            </Menu>
        </Popover> : null}
    </MenuTrigger>;
}
