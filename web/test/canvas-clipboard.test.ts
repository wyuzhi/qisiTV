import { expect, test } from "bun:test";
import { CANVAS_NODES_CLIPBOARD_PREFIX, CANVAS_NODES_JSON_CLIPBOARD_PREFIX, isCanvasNodeClipboardMarker, ownsCanvasClipboard, readCanvasClipboard } from "../src/lib/canvas/canvas-clipboard";

const element = (selector: string) => ({ closest: (selectors: string) => selectors.split(",").some(value => value.trim() === selector) });
const event = (text: string, files: File[] = []) => ({ clipboardData: { items: [], files, getData: () => text } }) as unknown as ClipboardEvent;
const forbiddenClipboard = {
    read: async () => { throw new Error("must not read system clipboard"); },
    readText: async () => { throw new Error("must not read system clipboard"); },
};

test("canvas paste yields to text editing and real overlays, including active focus", () => {
    for (const target of [{ tagName: "TEXTAREA" }, { isContentEditable: true }, element("[role='textbox']"), element(".ant-modal-wrap"), element(".ant-popover"), element(".ant-dropdown"), element(".ant-drawer"), element("[role='dialog']"), element("[role='menu']"), element("[data-director-workbench]")]) {
        expect(ownsCanvasClipboard(target, null)).toBe(false);
        expect(ownsCanvasClipboard(null, target)).toBe(false);
    }
    expect(ownsCanvasClipboard({ tagName: "DIV" }, null)).toBe(true);
});

test("focus on a canvas control button keeps paste on the canvas", () => {
    const button = element("[data-canvas-no-zoom]");
    expect(ownsCanvasClipboard(button, button)).toBe(true);
    const toolbar = element(".canvas-node-toolbar");
    expect(ownsCanvasClipboard(toolbar, toolbar)).toBe(true);
    expect(ownsCanvasClipboard(button, null)).toBe(true);
    expect(ownsCanvasClipboard(null, button)).toBe(true);
});

test("canvas does not take a paste from a text field focused inside a canvas control", () => {
    const input = { tagName: "INPUT", type: "text", closest: () => element("[data-canvas-no-zoom]") };
    expect(ownsCanvasClipboard(input, input)).toBe(false);
});

test("node clipboard markers are recognized from the shared prefixes", () => {
    expect(isCanvasNodeClipboardMarker(`${CANVAS_NODES_CLIPBOARD_PREFIX}1700000000000:2`)).toBe(true);
    expect(isCanvasNodeClipboardMarker(` ${CANVAS_NODES_JSON_CLIPBOARD_PREFIX}{}`)).toBe(true);
    expect(isCanvasNodeClipboardMarker("操作说明")).toBe(false);
});

test("plain text paste consumes the event without reading a stale system image", async () => {
    expect(await readCanvasClipboard(event("操作说明"), forbiddenClipboard)).toBe("操作说明");
});

test("empty paste does not reread previous text or images", async () => {
    expect(await readCanvasClipboard(event(""), forbiddenClipboard)).toBe("");
});

test("event image is read exactly once from the event files", async () => {
    const file = new File(["image"], "snapshot.png", { type: "image/png" });
    expect(await readCanvasClipboard(event("", [file]), forbiddenClipboard)).toEqual({ files: [file], unreadable: 0 });
});

test("context paste preserves a node marker ahead of an old image", async () => {
    const marker = "open-ai-canvas-nodes:copy";
    let imageReads = 0;
    const clipboard = {
        read: async () => [{ types: ["text/plain", "image/png"], getType: async (type: string) => {
            if (type === "image/png") imageReads++;
            return new Blob([marker]);
        } } as ClipboardItem],
        readText: forbiddenClipboard.readText,
    };
    expect(await readCanvasClipboard(null, clipboard)).toBe(marker);
    expect(imageReads).toBe(0);
});

test("successful empty system read does not fall back to a later clipboard value", async () => {
    expect(await readCanvasClipboard(null, { read: async () => [], readText: forbiddenClipboard.readText })).toBe("");
});

test("text-only webviews can paste when binary clipboard access is denied", async () => {
    expect(await readCanvasClipboard(null, { read: forbiddenClipboard.read, readText: async () => "text" })).toBe("text");
});

test("paste uses the complete image list once, even when items expose only a preview", async () => {
    const images = ["a.png", "b.png", "a.png"].map((name, i) => new File([String(i)], name, { type: "image/png" }));
    const files = images;
    const items = images.map(file => ({ kind: "file", type: file.type, getAsFile: () => file }));
    for (const data of [{ files, items }, { files, items: items.slice(0, 1) }, { files: [], items }]) {
        const snapshot = { clipboardData: { ...data, getData: () => "file names" } } as unknown as ClipboardEvent;
        const batch = await readCanvasClipboard(snapshot, forbiddenClipboard);
        if (typeof batch === "string") throw new Error("expected files");
        const result = batch.files;
        expect(result).toHaveLength(3);
        expect(result[0]).toBe(images[0]);
        expect(result[1]).toBe(images[1]);
        expect(result[2]).toBe(images[2]);
    }
});

test("context paste reads one representation per image in clipboard order", async () => {
    const read = async () => ["first", "second"].map(value => ({
        types: ["image/png", "image/jpeg"],
        getType: async (type: string) => new Blob([value], { type }),
    } as ClipboardItem));
    const batch = await readCanvasClipboard(null, { read, readText: forbiddenClipboard.readText });
    if (typeof batch === "string") throw new Error("expected files");
    const images = batch.files;
    expect(await Promise.all(images.map(image => image.text()))).toEqual(["first", "second"]);
    expect(images[0].name).not.toBe(images[1].name);
});

test("paste prefers audio files over names and preserves mixed media in order", async () => {
    const audio = new File(["sound"], "录音.wav", { type: "audio/wav" });
    const image = new File(["image"], "cover.png", { type: "image/png" });
    const untyped = new File(["sound"], "旁白.MP3");
    const generic = new File(["sound"], "track.m4a", { type: "application/octet-stream" });
    expect(await readCanvasClipboard(event("录音.wav", [audio]), forbiddenClipboard)).toEqual({ files: [audio], unreadable: 0 });
    const media = [audio, image, untyped, generic];
    const items = media.map(file => ({ kind: "file", getAsFile: () => file }));
    for (const files of [[], media, [image]]) {
        const snapshot = { clipboardData: { files, items, getData: () => "file names" } } as unknown as ClipboardEvent;
        const batch = await readCanvasClipboard(snapshot, forbiddenClipboard);
        if (typeof batch === "string") throw new Error("expected files");
        const result = batch.files;
        expect(result).toHaveLength(media.length);
        media.forEach((file, index) => expect(result[index]).toBe(file));
    }
});

test("context paste reads the audio track once, ahead of its cover artwork", async () => {
    const read = async () => [["image/png", "audio/mpeg", "audio/wav"], ["audio/x-wav"], ["image/jpeg"]].map(types => ({
        types,
        getType: async (type: string) => new Blob([type], { type }),
    } as ClipboardItem));
    const batch = await readCanvasClipboard(null, { read, readText: forbiddenClipboard.readText });
    if (typeof batch === "string") throw new Error("expected files");
    const files = batch.files;
    expect(files.map(file => file.type)).toEqual(["audio/mpeg", "audio/x-wav", "image/jpeg"]);
    expect(files.map(file => file.name.split(".").pop())).toEqual(["mp3", "wav", "jpg"]);
});

test("external videos and documents are not reduced to the attached filename", async () => {
    for (const name of ["movie.mp4", "take.MOV", "story.docx", "draft.md", "lines.txt"]) {
        const file = new File(["content"], name);
        expect(await readCanvasClipboard(event(name, [file]), forbiddenClipboard)).toEqual({ files: [file], unreadable: 0 });
    }
});

test("a missing second file prevents accidental single image replacement", async () => {
    const file = new File(["image"], "photo.png", { type: "image/png" });
    const snapshot = { clipboardData: { files: [file], items: [file, null].map(value => ({ kind: "file", getAsFile: () => value })) } } as unknown as ClipboardEvent;
    expect(await readCanvasClipboard(snapshot, forbiddenClipboard)).toEqual({ files: [file], unreadable: 1 });
});

test("context read isolates failed items and chooses video instead of poster", async () => {
    const read = async () => [["image/png", "video/mp4"], ["audio/wav"], ["image/png"]].map(types => ({
        types, getType: async (type: string) => {
            if (type === "audio/wav") throw new Error("unreadable");
            return new Blob([type], { type });
        },
    } as ClipboardItem));
    const result = await readCanvasClipboard(null, { read, readText: async () => "stale" });
    expect(result).toMatchObject({ unreadable: 1 });
    if (typeof result !== "string") expect(result.files.map(file => file.type)).toEqual(["video/mp4", "image/png"]);
});

test("one blocked text representation does not discard a readable media item", async () => {
    const read = async () => [{
        types: ["text/plain", "video/quicktime"],
        getType: async (type: string) => {
            if (type === "text/plain") throw new Error("text not available");
            return new Blob(["movie"], { type });
        },
    } as ClipboardItem];
    const batch = await readCanvasClipboard(null, { read, readText: forbiddenClipboard.readText });
    if (typeof batch === "string") throw new Error("expected a video");
    expect(batch.files[0]?.name).toBe("clipboard-video.mov");
});

test("right click never substitutes a cached node on an empty or rejected clipboard", async () => {
    const { pasteCanvasAtPosition } = await import("../src/pages/canvas/canvas-project-clipboard");
    for (const pasteSystemClipboard of [async () => false, async () => { throw new Error("denied"); }]) {
        let copied = 0;
        let warnings = 0;
        await pasteCanvasAtPosition({ x: 2, y: 4 }, {
            shouldPreferCopiedNodes: () => false,
            pasteCopiedNodes: () => { copied++; return true; },
            pasteSystemClipboard,
            warn: () => { warnings++; },
        });
        expect(copied).toBe(0);
        expect(warnings).toBe(1);
    }
});

test("independent clipboard text and image items form a batch instead of replacing an image", async () => {
    const read = async () => ["text/plain", "image/png"].map(type => ({
        types: [type], getType: async () => new Blob([type === "text/plain" ? "台词" : "pixels"], { type }),
    } as ClipboardItem));
    const result = await readCanvasClipboard(null, { read, readText: forbiddenClipboard.readText });
    if (typeof result === "string") throw new Error("expected a batch");
    expect(result.files.map(file => file.type.split(";")[0])).toEqual(["text/plain", "image/png"]);
    expect(await result.files[0].text()).toBe("台词");
});
