import { saveAs } from "file-saver";

type Destination = {
    write(data: Blob): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
};

type SavePicker = (options: {
    suggestedName: string;
    types: Array<{ description: string; accept: Record<string, string[]> }>;
}) => Promise<{ createWritable(): Promise<Destination> }>;

export type BrowserOutput = {
    streaming: boolean;
    write: (data: Blob) => Promise<void>;
    finish: () => Promise<"saved" | "download-started">;
    abort: () => Promise<void>;
};

// Open the save dialog synchronously within the click. A cancelled picker must
// never turn into an unsolicited download or a second request for the file.
export async function openBrowserOutput(
    name: string,
    type: string,
    description: string,
    fallbackDownload: (file: Blob, name: string) => void = saveAs,
): Promise<BrowserOutput | undefined> {
    const picker = typeof window !== "undefined" && (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
    let writer: Destination | undefined;
    if (picker && globalThis.navigator?.userActivation?.isActive !== false) {
        let handle: Awaited<ReturnType<SavePicker>> | undefined;
        try {
            handle = await picker.call(window, {
                suggestedName: name,
                types: [{ description, accept: { [type]: [name.slice(name.lastIndexOf("."))] } }],
            });
        } catch (error) {
            if (error instanceof Error && error.name === "AbortError") return;
            if (!(error instanceof Error && error.name === "SecurityError")) {
                throw new Error("无法写入所选位置，请检查文件权限或换一个文件夹");
            }
        }
        if (handle) {
            try { writer = await handle.createWritable(); }
            catch { throw new Error("无法写入所选位置，请检查文件权限或换一个文件夹"); }
        }
    }
    const buffer: Blob[] = [];
    return {
        streaming: Boolean(writer),
        async write(data) {
            if (writer) await writer.write(data);
            else buffer.push(data);
        },
        async finish() {
            if (writer) {
                await writer.close();
                return "saved";
            }
            fallbackDownload(new Blob(buffer, { type }), name);
            buffer.length = 0;
            return "download-started";
        },
        async abort() {
            buffer.length = 0;
            await writer?.abort().catch(() => undefined);
        },
    };
}
