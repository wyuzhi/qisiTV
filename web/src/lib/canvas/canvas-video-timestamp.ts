/** 将秒数格式化为 MM:SS 或 MM:SS.d 标签，供视频播放器与助手返工指令共用。 */
export function formatVideoTimestampLabel(seconds: number): string {
    const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    const totalTenths = Math.round(clamped * 10);
    const wholeSeconds = Math.floor(totalTenths / 10);
    const tenths = totalTenths % 10;
    const mins = Math.floor(wholeSeconds / 60);
    const secs = wholeSeconds % 60;
    const base = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    return tenths > 0 ? `${base}.${tenths}` : base;
}
