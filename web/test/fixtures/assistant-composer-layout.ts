import { expect } from "bun:test";
import type { Page } from "playwright";

export async function verifyConversationComposerLayout(page: Page) {
    const shell = page.locator(".canvas-assistant-page-composer-dock .canvas-assistant-composer");
    const add = shell.getByRole("button", { name: "添加素材或技能", exact: true });
    const send = shell.getByRole("button", { name: "发送", exact: true });
    const thread = page.locator(".canvas-assistant-page-thread");
    const editor = shell.getByRole("textbox", { name: "给助手的消息" });
    await shell.waitFor();

    for (const width of [1440, 460]) {
        await page.setViewportSize({ width, height: 760 });
        const [frame, content, input, addButton, sendButton] = await Promise.all([
            shell.boundingBox(), thread.boundingBox(), editor.boundingBox(), add.boundingBox(), send.boundingBox(),
        ]);
        expect(Math.abs(frame!.x - content!.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(frame!.width - content!.width)).toBeLessThanOrEqual(1);
        expect(input!.y - frame!.y).toBeGreaterThanOrEqual(14);
        expect(addButton!.width).toBe(28);
        expect(addButton!.height).toBe(28);
        expect(await add.innerText()).toBe("");
        expect(await send.innerText()).toBe("");
        expect(await send.locator("svg").count()).toBe(1);
        expect(sendButton!.width).toBe(sendButton!.height);
        expect(sendButton!.x + sendButton!.width).toBeLessThan(frame!.x + frame!.width);
        expect(sendButton!.y + sendButton!.height).toBeLessThan(frame!.y + frame!.height);
        expect(await shell.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    }
    await add.click();
    await page.getByRole("menuitem", { name: "文件和素材", exact: true }).waitFor();
}
