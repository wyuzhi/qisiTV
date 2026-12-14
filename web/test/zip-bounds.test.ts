import { describe, expect, test } from "bun:test";
import { ARCHIVE_MAX_ENTRY_BYTES, ARCHIVE_MAX_FILES, createZip, readZip, validateArchiveFiles } from "../src/lib/zip";

describe("browser archive round trip", () => {
    test("checks the actual byte and file limits before reading blobs, including native-only resources", async () => {
        let read = false;
        class Stub extends Blob {
            get size() { return ARCHIVE_MAX_ENTRY_BYTES; }
            async arrayBuffer() { read = true; return super.arrayBuffer(); }
        }
        const first = { name: "clip", data: new Stub() };
        const next = { name: "clip2", data: "", resourceBytes: ARCHIVE_MAX_ENTRY_BYTES };
        validateArchiveFiles([first, next]);
        await expect(createZip([first, next, { name: "文本", data: "图" }])).rejects.toThrow(/体积/);
        expect(() => validateArchiveFiles([{ ...next, resourceBytes: ARCHIVE_MAX_ENTRY_BYTES + 1 }])).toThrow(/文件过大/);
        expect(() => validateArchiveFiles(Array(ARCHIVE_MAX_FILES + 1).fill(first))).toThrow(/数量/);
        expect(read).toBe(false);
    });

    test("store and reload UTF-8, reject duplicate names and cancel mid-read", async () => {
        const entry = { name: "文件/镜头", data: "成片" };
        expect(await (await readZip(await createZip([entry]))).get(entry.name)?.text()).toBe(entry.data);
        await expect(createZip([entry, { ...entry, name: "文件/./镜头" }])).rejects.toThrow(/重名/);
        const controller = new AbortController();
        const archive = createZip([entry], controller.signal);
        controller.abort();
        await expect(archive).rejects.toMatchObject({ name: "AbortError" });
    });
});
