import { expect } from "bun:test";
import type { Locator, Page } from "playwright";

export async function verifyAssistantAttachmentHover(page: Page, thumbnail: Locator, name: string) {
    const poster = page.locator(".ant-popover:visible").getByAltText(name, { exact: true });
    const player = page.getByLabel(`预览 ${name}`, { exact: true }).and(page.locator("video"));
    expect(await thumbnail.locator("svg").count()).toBe(0);
    await thumbnail.hover();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    expect(await player.count()).toBe(0);

    await thumbnail.hover();
    await poster.waitFor();
    expect((await poster.boundingBox())!.y).toBeLessThan((await thumbnail.boundingBox())!.y);
    expect(await poster.evaluate(element => {
        const { backgroundColor, borderTopWidth, boxShadow, padding } = getComputedStyle(element.closest(".ant-popover-container")!);
        return { backgroundColor, borderTopWidth, boxShadow, padding };
    })).toEqual({ backgroundColor: "rgba(0, 0, 0, 0)", borderTopWidth: "0px", boxShadow: "none", padding: "0px" });

    const handle = await player.elementHandle({ timeout: 1200 });
    await page.waitForFunction(video => video instanceof HTMLVideoElement && video.currentTime > 0 && !video.paused, handle, { timeout: 5000 });
    expect(await player.evaluate((video: HTMLVideoElement) => video.muted && video.playsInline)).toBe(true);
    await page.mouse.move(0, 0);
    await player.waitFor({ state: "detached" });
    expect(await handle!.evaluate((video: HTMLVideoElement) => video.paused && !video.hasAttribute("src"))).toBe(true);
}

async function verifyMessageThumbnails(page: Page) {
    const bubble = page.locator(".canvas-assistant-user").filter({ hasText: "按这个镜头 @视频 1" });
    const message = bubble.locator("..");
    const videoThumb = message.locator('.canvas-assistant-media-thumb[aria-label="预览 motion.mp4"]');
    const imageThumb = message.getByRole("button", { name: "预览 画布人像", exact: true });
    await videoThumb.waitFor();
    const videoBox = (await videoThumb.boundingBox())!;
    const imageBox = (await imageThumb.boundingBox())!;
    const bubbleBox = (await bubble.boundingBox())!;
    expect(videoBox.width).toBe(videoBox.height);
    expect(imageBox.width).toBe(imageBox.height);
    expect(videoBox.width).toBeLessThanOrEqual(72);
    expect(videoBox.y + videoBox.height).toBeLessThan(bubbleBox.y);
    expect(Math.abs(imageBox.x + imageBox.width - bubbleBox.x - bubbleBox.width)).toBeLessThan(2);
    expect(await page.locator(".canvas-assistant-log .canvas-assistant-attachment video").count()).toBe(0);
    return videoThumb;
}

export async function verifyPendingAssistantMedia(page: Page) {
    let continueChat!: () => void;
    const ready = new Promise<void>(resolve => { continueChat = resolve; });
    await page.route("**/api/assistant/turns", async route => {
        await ready;
        await route.continue();
    }, { times: 1 });
    try {
        await page.getByRole("button", { name: "发送", exact: true }).click();
        await verifyMessageThumbnails(page);
    } finally {
        continueChat();
    }
}

export async function verifySentAssistantMedia(page: Page) {
    const imageOnly = page.locator(".canvas-assistant-log .canvas-assistant-user-message")
        .filter({ has: page.getByRole("button", { name: "预览 portrait.jpg", exact: true }) });
    expect(await imageOnly.count()).toBe(1);
    expect(await imageOnly.locator(".canvas-assistant-user").count()).toBe(0);

    const thumbnail = await verifyMessageThumbnails(page);
    await thumbnail.click();
    expect(await page.getByRole("dialog", { name: "motion.mp4" }).count()).toBe(0);
    const video = await page.locator('video[aria-label="预览 motion.mp4"]').elementHandle({ timeout: 1500 });
    await page.waitForFunction(player => player instanceof HTMLVideoElement && player.currentTime > 0 && !player.paused, video, { timeout: 5000 });
    await page.mouse.move(0, 0);
    await page.locator('video[aria-label="预览 motion.mp4"]').waitFor({ state: "detached" });

    await page.getByRole("button", { name: "预览 画布人像", exact: true }).click();
    const imageDialog = page.getByRole("dialog", { name: "画布人像" });
    await imageDialog.waitFor();
    await imageDialog.getByRole("button", { name: "Close", exact: true }).click();
    await imageDialog.waitFor({ state: "hidden" });
}
