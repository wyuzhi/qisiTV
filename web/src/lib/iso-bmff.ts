// MP4 / MOV 大端字节序。读取顶层头部时 end 可指向磁盘文件末尾，内存中只需保留头部。
export function u32(bytes: Uint8Array, offset: number) {
    if (offset + 4 > bytes.byteLength) return 0;
    return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
}

export function ascii4(bytes: Uint8Array, offset: number) {
    if (offset + 4 > bytes.byteLength) return "";
    return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

export function readIsoBox(bytes: Uint8Array, offset: number, end: number) {
    if (offset + 8 > Math.min(end, bytes.byteLength)) return undefined;
    let size = u32(bytes, offset);
    const type = ascii4(bytes, offset + 4);
    let header = 8;
    if (size === 1) {
        if (offset + 16 > Math.min(end, bytes.byteLength)) return undefined;
        const high = u32(bytes, offset + 8);
        const low = u32(bytes, offset + 12);
        if (high > 0x1fffff) return undefined;
        size = high * 0x100000000 + low;
        header = 16;
    } else if (size === 0) {
        size = end - offset;
    }
    if (size < header || offset + size > end) return undefined;
    return { type, size, start: offset, payloadStart: offset + header, payloadEnd: offset + size };
}

type Box = NonNullable<ReturnType<typeof readIsoBox>>;
type MovieInfo = { width?: number; height?: number; durationMs?: number; hasAudio?: boolean };
const MAX_MOVIE_HEADER = 4 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 64;

function durationMs(bytes: Uint8Array, box: Box) {
    const version = bytes[box.payloadStart];
    if (version !== 0 && version !== 1) return;
    const pos = box.payloadStart + (version === 1 ? 20 : 12);
    if (pos + (version === 1 ? 12 : 8) > box.payloadEnd) return;
    const scale = u32(bytes, pos);
    const ticks = version === 1 ? u32(bytes, pos + 4) * 0x100000000 + u32(bytes, pos + 8) : u32(bytes, pos + 4);
    if (!scale || !Number.isSafeInteger(ticks) || (version === 0 && ticks === 0xffffffff)) return;
    const ms = Math.round(ticks / scale * 1000);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

function displaySize(bytes: Uint8Array, box: Box) {
    const version = bytes[box.payloadStart];
    if (version !== 0 && version !== 1) return;
    const matrix = box.payloadStart + (version === 1 ? 52 : 40);
    if (matrix + 44 > box.payloadEnd) return;
    const width = Math.round(u32(bytes, matrix + 36) / 65536);
    const height = Math.round(u32(bytes, matrix + 40) / 65536);
    if (!width || !height) return;
    // 手机竖拍文件通常以横向像素保存，显示方向由轨道矩阵指定。
    if (!u32(bytes, matrix) && !u32(bytes, matrix + 16) && u32(bytes, matrix + 4) && u32(bytes, matrix + 12)) {
        return { width: height, height: width };
    }
    return { width, height };
}

function inspectMovie(bytes: Uint8Array, movie: Box): MovieInfo | undefined {
    const info: MovieInfo = {};
    let remaining = 8192;
    function children(parent: Box, accept: (child: Box) => void) {
        let pos = parent.payloadStart;
        while (pos < parent.payloadEnd) {
            const child = readIsoBox(bytes, pos, parent.payloadEnd);
            if (!child || --remaining < 0) throw new Error("无效的视频元数据");
            accept(child);
            pos = child.payloadEnd;
        }
    }
    try {
        // 只查看 moov / trak / mdia 三层。跳过样本表，不分配与帧数成比例的数组。
        let unknownTrack = false;
        children(movie, (box) => {
            if (box.type === "mvhd") info.durationMs = durationMs(bytes, box);
            if (box.type !== "trak") return;
            let handler = "";
            let size: ReturnType<typeof displaySize>;
            children(box, (track) => {
                if (track.type === "tkhd") size = displaySize(bytes, track);
                if (track.type !== "mdia") return;
                children(track, (media) => {
                    if (media.type === "hdlr" && media.payloadStart + 12 <= media.payloadEnd) handler = ascii4(bytes, media.payloadStart + 8);
                });
            });
            if (handler === "soun") info.hasAudio = true;
            if (handler === "vide") {
                info.hasAudio ??= false;
                if (!info.width && size) Object.assign(info, size);
            }
            if (!handler) unknownTrack = true;
        });
        if (unknownTrack && info.hasAudio === false) delete info.hasAudio;
        return info;
    } catch {
        return undefined;
    }
}

/** 跳过 mdat 等大块，只按文件偏移读取有限个头部和一个完整 moov，不依赖解码器或显示帧。 */
export async function readLocalMovieInfo(blob: Blob): Promise<MovieInfo | undefined> {
    let offset = 0;
    try {
        for (let i = 0; i < MAX_TOP_LEVEL_BOXES && offset + 8 <= blob.size; i++) {
            const header = new Uint8Array(await blob.slice(offset, offset + 16).arrayBuffer());
            const box = readIsoBox(header, 0, blob.size - offset);
            if (!box) return;
            if (box.type === "moov") {
                if (box.size > MAX_MOVIE_HEADER) return;
                const bytes = new Uint8Array(await blob.slice(offset, offset + box.size).arrayBuffer());
                if (bytes.length !== box.size) return;
                return inspectMovie(bytes, box);
            }
            offset += box.size;
        }
    } catch {
        // 文件不可读时由原件保存路径报告错误。附加信息读取失败不应阻塞保存。
        return;
    }
}

/** 正常从文件头按边界逐块访问；尾部 Range 可能从上一个块中间开始。 */
export function readMovieAudio(bytes: Uint8Array, suffix = false) {
    if (suffix) {
        let matches = 0;
        for (let marker = bytes.indexOf(0x6d, 4); marker >= 0; marker = bytes.indexOf(0x6d, marker + 1)) {
            if (ascii4(bytes, marker) !== "moov") continue;
            if (++matches > MAX_TOP_LEVEL_BOXES) return;
            const movie = readIsoBox(bytes, marker - 4, bytes.length);
            if (movie) return inspectMovie(bytes, movie)?.hasAudio;
        }
        return;
    }
    let offset = 0;
    for (let i = 0; i < MAX_TOP_LEVEL_BOXES; i++) {
        const box = readIsoBox(bytes, offset, bytes.length);
        if (!box) return;
        if (box.type === "moov") return inspectMovie(bytes, box)?.hasAudio;
        offset = box.payloadEnd;
    }
}
