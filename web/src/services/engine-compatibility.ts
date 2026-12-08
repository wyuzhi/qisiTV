/** Only open native sessions that protect model credentials on the current LikeAI route. */
export const MINIMUM_ENGINE_VERSION = "2.8.5-web-beta.1";

export function engineCompatibilityError(version: string, secureLikeAITransport: boolean | undefined): string | undefined {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(version || "");
    const [major, minor, patch] = match ? match.slice(1, 4).map(Number) : [];
    if (secureLikeAITransport === true && major === 2 && (minor > 8 || (minor === 8 && patch >= 5))) return;
    return `本机引擎版本${match ? ` ${version}` : "未知"}与当前网页不兼容。请安装 ${MINIMUM_ENGINE_VERSION} 或更新的 2.x 引擎，重新打开并连接。已有项目和素材继续保留在本机。`;
}
