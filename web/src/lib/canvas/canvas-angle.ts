export type CanvasImageAngleParams = {
    horizontalAngle: number;
    pitchAngle: number;
    cameraDistance: number;
    wideAngle: boolean;
};

function normalizeHorizontalAngle(angle: number) {
    if (!Number.isFinite(angle)) return 0;
    const rounded = Math.round(angle) || 0;
    if (rounded === 0) return 0;
    const wrapped = ((((rounded + 180) % 360) + 360) % 360) - 180;
    if (wrapped === 0) return 0;
    return wrapped === -180 && rounded > 0 ? 180 : wrapped;
}

function normalizePitchAngle(angle: number) {
    if (!Number.isFinite(angle)) return 0;
    return Math.round(Math.min(60, Math.max(-60, angle))) || 0;
}

export function describeAngleDistance(distance: number) {
    if (distance <= 3) return "近景";
    if (distance >= 7) return "全景";
    return "中景";
}

function describeAngleHorizontalLabel(angle: number) {
    const normalized = normalizeHorizontalAngle(angle);
    const abs = Math.abs(normalized);
    if (abs === 0) return "正面视角";
    if (abs === 180) return "背面视角";
    return normalized > 0 ? `右侧机位 ${abs}°` : `左侧机位 ${abs}°`;
}

function describeAngleHorizontalPrompt(angle: number) {
    const normalized = normalizeHorizontalAngle(angle);
    const abs = Math.abs(normalized);
    if (abs === 0) {
        return "摄影机保持在主体正前方方位，主体正面朝向镜头方向";
    }
    if (abs >= 175) {
        return "摄影机绕至主体正后方 180 度拍摄完全背面视角，主体背对镜头";
    }
    if (normalized > 0) {
        if (abs < 75) {
            return `摄影机从原图正面朝画面右侧水平绕行 ${abs} 度，在画面右前方位置向内拍摄；主体原地不动，呈现原图右半侧这一面的半侧面视角，成片中主体面向画面左前方`;
        }
        if (abs <= 105) {
            return `摄影机从原图正面朝画面右侧水平绕行 ${abs} 度，在画面正右侧位置向内拍摄纯侧面视角；主体原地不动，呈现原图右半侧的侧面轮廓，成片中主体面向画面左侧`;
        }
        return `摄影机从原图正面朝画面右侧水平绕行 ${abs} 度，在画面右后方位置向内拍摄侧后视角；主体原地不动，可见主体背部与原图右半侧轮廓，成片中主体背对镜头朝向画面左后方`;
    }
    if (abs < 75) {
        return `摄影机从原图正面朝画面左侧水平绕行 ${abs} 度，在画面左前方位置向内拍摄；主体原地不动，呈现原图左半侧这一面的半侧面视角，成片中主体面向画面右前方`;
    }
    if (abs <= 105) {
        return `摄影机从原图正面朝画面左侧水平绕行 ${abs} 度，在画面正左侧位置向内拍摄纯侧面视角；主体原地不动，呈现原图左半侧的侧面轮廓，成片中主体面向画面右侧`;
    }
    return `摄影机从原图正面朝画面左侧水平绕行 ${abs} 度，在画面左后方位置向内拍摄侧后视角；主体原地不动，可见主体背部与原图左半侧轮廓，成片中主体背对镜头朝向画面右后方`;
}

function describeAnglePitchLabel(angle: number) {
    const pitch = normalizePitchAngle(angle);
    if (pitch === 0) return "水平视角";
    return pitch > 0 ? `俯拍 ${pitch}°` : `仰拍 ${Math.abs(pitch)}°`;
}

function describeAnglePitchPrompt(angle: number) {
    const pitch = normalizePitchAngle(angle);
    if (pitch === 0) return "镜头保持与主体平齐的水平平视高度";
    return pitch > 0
        ? `机位抬高并向下俯视 ${pitch} 度高机位拍摄`
        : `机位压低并向上仰视 ${Math.abs(pitch)} 度低机位拍摄`;
}

export function buildAngleLabel(params: CanvasImageAngleParams) {
    const horizontal = describeAngleHorizontalLabel(params.horizontalAngle);
    const pitch = describeAnglePitchLabel(params.pitchAngle);
    const shot = describeAngleDistance(params.cameraDistance);
    return `AI 多角度：${horizontal}，${pitch}，${shot}（${params.cameraDistance.toFixed(1)}），${params.wideAngle ? "广角" : "标准"}镜头`;
}

export function buildAnglePrompt(params: CanvasImageAngleParams) {
    const horizontal = describeAngleHorizontalPrompt(params.horizontalAngle);
    const pitch = describeAnglePitchPrompt(params.pitchAngle);
    const shot = describeAngleDistance(params.cameraDistance);
    const lens = params.wideAngle ? "广角镜头" : "标准镜头";
    return `基于参考图重新生成同一主体与场景的新机位画面，保持主体身份、五官/外观、颜色、材质、服装与画面风格一致，不要只做透视变形。${horizontal}；${pitch}；景别为${shot}（镜头距离 ${params.cameraDistance.toFixed(1)}），${lens}。`;
}
